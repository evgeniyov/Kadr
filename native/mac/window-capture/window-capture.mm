// Window recording without the sharing badge.
//
// macOS replaces the traffic lights of a window with a badge while a stream captures that
// window or its app. A stream of the display that leaves out the other windows is not marked
// that way, so this module captures the display, cropped to the window.
//
// The same way it captures a whole display without Kadr's recording indicator, which macOS 15
// and later would record in spite of its content protection.
//
// It runs inside the app, not in kadr-helper, because Electron needs the IOSurface of a
// frame in its own process to hand it to a renderer without copying pixels.
//
//   start({ windowId, scale, fps }, onFrame, onEnd) -> stop()
//   start({ displayId, hiddenWindowIds, scale, fps, stopWhenAsleep }, onFrame, onEnd) -> stop()
//     onFrame({ surface: Buffer(IOSurfaceRef), width, height, timestamp, release })
//     onEnd(message)   once, when the window, the display or the stream is gone
//   displayAsleep(displayId) -> boolean

#import <AppKit/AppKit.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#include <node_api.h>

static const int kQueueDepth = 8;  // the most that ScreenCaptureKit allows
static const int kMaxFramesInUse = kQueueDepth - 1;  // or the stream stalls
static const int64_t kSettle = 50 * NSEC_PER_MSEC;
static const int64_t kWatch = 250 * NSEC_PER_MSEC;

static const int kListingAttempts = 5;
static const int kDisplayAttempts = 20;

@interface WindowCapture : NSObject <SCStreamOutput, SCStreamDelegate>
@property(nonatomic) BOOL stopWhenAsleep;
@property(nonatomic) napi_threadsafe_function frames;
@property(nonatomic) napi_threadsafe_function ends;
@end

struct Frame {
  CVPixelBufferRef pixels;
  double timestamp;
  __strong WindowCapture *owner;
};

@implementation WindowCapture {
  dispatch_queue_t _queue;  // every ivar below is used only here
  SCStream *_stream;
  CGWindowID _window;  // none when a whole display is captured
  NSSet<NSNumber *> *_hidden;  // windows left out of a whole display
  int _attempts;
  pid_t _pid;
  double _scale;
  int _fps;
  CGDirectDisplayID _display;
  CGRect _bounds;
  NSSet<NSNumber *> *_foreign;  // windows the current filter leaves out
  NSCountedSet<NSNumber *> *_unlisted;  // foreign windows that ScreenCaptureKit did not list, with the attempts
  BOOL _updating;
  double _filterSince;  // host time in seconds, older frames show what the last filter let through
  BOOL _ended;
  int _inUse;
  CMSampleBufferRef _skipped;  // newest frame that came while the crop was changing
}

- (instancetype)initWithWindow:(CGWindowID)window scale:(double)scale fps:(int)fps {
  if ((self = [super init])) {
    _queue = dispatch_queue_create("app.kadr.window-capture", DISPATCH_QUEUE_SERIAL);
    _window = window;
    _scale = scale;
    _fps = fps;
    _updating = YES;
    _unlisted = [NSCountedSet set];
  }
  return self;
}

- (instancetype)initWithDisplay:(CGDirectDisplayID)display hidden:(NSSet<NSNumber *> *)hidden scale:(double)scale fps:(int)fps {
  if ((self = [self initWithWindow:kCGNullWindowID scale:scale fps:fps])) {
    _display = display;
    _hidden = hidden;
  }
  return self;
}

- (void)start {
  dispatch_async(_queue, ^{
    [self refresh];
    [self watch];
  });
}

- (void)stop {
  dispatch_async(_queue, ^{ [self endWithMessage:nil]; });
}

- (void)frameReleased {
  dispatch_async(_queue, ^{ self->_inUse--; });
}

- (void)endWithMessage:(NSString *)message {
  if (_ended) return;
  _ended = YES;
  [self skip:nil];
  [_stream stopCaptureWithCompletionHandler:^(NSError *error) {}];
  _stream = nil;
  if (message) napi_call_threadsafe_function(_ends, strdup(message.UTF8String), napi_tsfn_nonblocking);
  napi_release_threadsafe_function(_frames, napi_tsfn_release);
  napi_release_threadsafe_function(_ends, napi_tsfn_release);
}

// ---- What is on the screen -----------------------------------------------------

static CGRect boundsOf(NSDictionary *info) {
  CGRect r = CGRectNull;
  CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)info[(id)kCGWindowBounds], &r);
  return r;
}

static NSDictionary *infoOf(CGWindowID window) {
  // Unlike CGWindowListCopyWindowInfo this also finds a minimized window.
  const void *ids[] = {(const void *)(uintptr_t)window};
  CFArrayRef array = CFArrayCreate(nullptr, ids, 1, nullptr);
  NSArray *list = CFBridgingRelease(CGWindowListCreateDescriptionFromArray(array));
  CFRelease(array);
  return list.firstObject;
}

static CGDirectDisplayID displayOf(CGRect bounds) {
  CGDirectDisplayID ids[16];
  uint32_t count = 0;
  CGGetDisplaysWithRect(bounds, 16, ids, &count);
  CGDirectDisplayID best = kCGNullDirectDisplay;
  double most = 0;
  for (uint32_t i = 0; i < count; i++) {
    CGRect r = CGRectIntersection(CGDisplayBounds(ids[i]), bounds);
    if (r.size.width * r.size.height > most) {
      most = r.size.width * r.size.height;
      best = ids[i];
    }
  }
  return best;
}

/// Dialogs, sheets and menus of the app belong in the recording. A document window beside or
/// on top of the recorded one does not: it is a normal window that reaches outside of it.
- (BOOL)isForeign:(NSDictionary *)info to:(CGRect)bounds {
  if ([info[(id)kCGWindowNumber] unsignedIntValue] == _window) return NO;
  if ([info[(id)kCGWindowOwnerPID] intValue] != _pid) return YES;
  return [info[(id)kCGWindowLayer] intValue] == 0 && !CGRectContainsRect(CGRectInset(bounds, -1, -1), boundsOf(info));
}

/// Whether the filter shows a foreign window over the recorded one, or hides a dialog.
- (BOOL)filterIsStale:(CGRect)bounds {
  NSArray *above = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenAboveWindow, _window));
  for (NSDictionary *info in above) {
    if (!CGRectIntersectsRect(boundsOf(info), bounds)) continue;
    if ([self isForeign:info to:bounds] != [_foreign containsObject:info[(id)kCGWindowNumber]]) return YES;
  }
  return NO;
}

// ---- Stream --------------------------------------------------------------------

/// Chromium rejects a 4:2:0 surface with an odd side.
static size_t evenSize(double size) {
  return MAX(2, ((size_t)ceil(size - 0.01) + 1) / 2 * 2);
}

- (SCStreamConfiguration *)configurationFor:(CGRect)bounds {
  CGRect screen = CGDisplayBounds(_display);
  CGRect visible = CGRectIntersection(bounds, screen);
  SCStreamConfiguration *cfg = [SCStreamConfiguration new];
  cfg.sourceRect = CGRectOffset(visible, -screen.origin.x, -screen.origin.y);
  cfg.width = evenSize(bounds.size.width * _scale);
  cfg.height = evenSize(bounds.size.height * _scale);
  if (!CGRectEqualToRect(visible, bounds)) {  // the part outside of the display stays black
    cfg.destinationRect = CGRectMake((visible.origin.x - bounds.origin.x) * _scale, (visible.origin.y - bounds.origin.y) * _scale,
                                     visible.size.width * _scale, visible.size.height * _scale);
  }
  cfg.scalesToFit = YES;
  cfg.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange;
  cfg.colorMatrix = kCGDisplayStreamYCbCrMatrix_ITU_R_709_2;
  cfg.colorSpaceName = kCGColorSpaceSRGB;
  cfg.minimumFrameInterval = CMTimeMake(1, _fps);
  cfg.queueDepth = kQueueDepth;
  cfg.showsCursor = YES;
  return cfg;
}

/// Builds the filter for the current windows and starts the stream or updates it.
- (void)refresh {
  _updating = YES;
  if (_window == kCGNullWindowID) return [self refreshDisplay];
  NSDictionary *info = infoOf(_window);
  if (!info) return [self endWithMessage:@"window closed"];
  CGRect bounds = boundsOf(info);
  _pid = [info[(id)kCGWindowOwnerPID] intValue];
  NSMutableSet *foreign = [NSMutableSet set];
  NSArray *all = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly, kCGNullWindowID));
  for (NSDictionary *other in all) {
    if ([self isForeign:other to:bounds]) [foreign addObject:other[(id)kCGWindowNumber]];
  }
  [SCShareableContent getShareableContentExcludingDesktopWindows:NO
                                             onScreenWindowsOnly:YES
                                               completionHandler:^(SCShareableContent *content, NSError *error) {
    dispatch_async(self->_queue, ^{
      if (self->_ended) return;
      if (!content) return [self endWithMessage:error.localizedDescription ?: @"no shareable content"];
      [self applyContent:content bounds:bounds foreign:foreign];
    });
  }];
}

- (void)refreshDisplay {
  if (!CGDisplayIsActive(_display)) return [self endWithMessage:@"display is gone"];
  CGRect bounds = CGDisplayBounds(_display);
  [SCShareableContent getShareableContentExcludingDesktopWindows:NO
                                             onScreenWindowsOnly:NO
                                               completionHandler:^(SCShareableContent *content, NSError *error) {
    dispatch_async(self->_queue, ^{
      if (self->_ended) return;
      if (!content) return [self endWithMessage:error.localizedDescription ?: @"no shareable content"];
      NSMutableSet *listed = [NSMutableSet set];
      for (SCWindow *w in content.windows) [listed addObject:@(w.windowID)];
      if (![self->_hidden isSubsetOfSet:listed]) {  // a new window takes a moment to be listed
        if (++self->_attempts > kDisplayAttempts) return [self endWithMessage:@"the indicator cannot be left out"];
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, kSettle), self->_queue, ^{ if (!self->_ended) [self refreshDisplay]; });
        return;
      }
      [self applyContent:content bounds:bounds foreign:self->_hidden];
    });
  }];
}

- (void)applyContent:(SCShareableContent *)content bounds:(CGRect)bounds foreign:(NSSet *)foreign {
  CGDirectDisplayID wanted = _window == kCGNullWindowID ? _display : displayOf(bounds);
  SCDisplay *display = nil;
  for (SCDisplay *d in content.displays) if (d.displayID == wanted) display = d;
  if (!display) {
    if (!_stream) return [self endWithMessage:@"window is not on a display"];
    _updating = NO;
    return;
  }
  NSMutableArray *excluded = [NSMutableArray array];
  NSMutableSet *unlisted = [foreign mutableCopy];
  for (SCWindow *w in content.windows) {
    if (![foreign containsObject:@(w.windowID)]) continue;
    [excluded addObject:w];
    [unlisted removeObject:@(w.windowID)];
  }
  // A new window takes a moment to be listed. Until then it counts as missing from the filter,
  // which holds the frames back. Some system windows, like the cursor, are never listed.
  NSMutableSet *settled = [foreign mutableCopy];
  for (NSNumber *window in unlisted) {
    [_unlisted addObject:window];
    if ([_unlisted countForObject:window] < kListingAttempts) [settled removeObject:window];
  }
  _foreign = settled;
  _display = wanted;
  _bounds = bounds;
  SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:display excludingWindows:excluded];
  SCStreamConfiguration *cfg = [self configurationFor:bounds];
  void (^done)(NSError *) = ^(NSError *error) {
    dispatch_async(self->_queue, ^{
      if (self->_ended) return;
      if (error) return [self endWithMessage:error.localizedDescription];
      self->_updating = NO;
      // A still window sends one frame for the new crop, possibly before this point.
      dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 100 * NSEC_PER_MSEC), self->_queue, ^{ [self deliverSkipped]; });
    });
  };
  if (_stream) {
    SCStream *stream = _stream;
    [stream updateContentFilter:filter completionHandler:^(NSError *error) {
      if (error) return done(error);
      // Frames from before the update keep coming for a moment, stamped slightly ahead of the
      // clock. The new configuration makes even a still window send a frame after them.
      dispatch_after(dispatch_time(DISPATCH_TIME_NOW, kSettle), self->_queue, ^{
        self->_filterSince = CMTimeGetSeconds(CMClockGetTime(CMClockGetHostTimeClock()));
        [stream updateConfiguration:cfg completionHandler:done];
      });
    }];
    return;
  }
  _stream = [[SCStream alloc] initWithFilter:filter configuration:cfg delegate:self];
  NSError *error = nil;
  if (![_stream addStreamOutput:self type:SCStreamOutputTypeScreen sampleHandlerQueue:_queue error:&error]) {
    return [self endWithMessage:error.localizedDescription];
  }
  SCStream *stream = _stream;
  [stream startCaptureWithCompletionHandler:^(NSError *e) {
    dispatch_async(self->_queue, ^{
      // Stopping a stream that is still starting fails, so do it now.
      if (self->_ended && !e) [stream stopCaptureWithCompletionHandler:^(NSError *) {}];
      else done(e);
    });
  }];
}

- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
  dispatch_async(_queue, ^{ [self endWithMessage:error.localizedDescription]; });
}

static double timeOf(CMSampleBufferRef sample) {
  return CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sample));
}

- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)sample ofType:(SCStreamOutputType)type {
  if (_ended || !CMSampleBufferGetImageBuffer(sample)) return;  // no picture: nothing changed
  if (_updating) return [self skip:sample];
  [self skip:nil];
  if (timeOf(sample) > _filterSince) [self send:sample];
}

- (void)skip:(CMSampleBufferRef)sample {
  if (sample) CFRetain(sample);
  if (_skipped) CFRelease(_skipped);
  _skipped = sample;
}

- (void)deliverSkipped {
  if (!_skipped || _updating) return;
  if (timeOf(_skipped) > _filterSince) [self send:_skipped];
  [self skip:nil];
}

/// A closed window sends no frames, and a still one may send its last before the move is known.
- (void)watch {
  if (_ended) return;
  if (!_updating) [self isCurrent];
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, kWatch), _queue, ^{ [self watch]; });
}

/// Whether frames show the window as it is now. Starts an update if they do not.
- (BOOL)isCurrent {
  if (_window == kCGNullWindowID) {
    if (_stopWhenAsleep && CGDisplayIsAsleep(_display)) {
      [self endWithMessage:@"display went to sleep"];
      return NO;
    }
    if (CGDisplayIsActive(_display) && CGRectEqualToRect(CGDisplayBounds(_display), _bounds)) return YES;
    [self refresh];
    return NO;
  }
  NSDictionary *info = infoOf(_window);
  if (!info) {
    [self endWithMessage:@"window closed"];
    return NO;
  }
  // Minimized or on another desktop: the video keeps the last picture.
  if (![info[(id)kCGWindowIsOnscreen] boolValue]) return NO;
  CGRect bounds = boundsOf(info);
  if (CGRectEqualToRect(bounds, _bounds) && ![self filterIsStale:bounds]) return YES;
  [self refresh];
  return NO;
}

- (void)send:(CMSampleBufferRef)sample {
  if (![self isCurrent] || _inUse >= kMaxFramesInUse) return;
  CVPixelBufferRef pixels = CMSampleBufferGetImageBuffer(sample);
  Frame *frame = new Frame{CVPixelBufferRetain(pixels), timeOf(sample) * 1e6, self};
  _inUse++;
  if (napi_call_threadsafe_function(_frames, frame, napi_tsfn_nonblocking) != napi_ok) {
    CVPixelBufferRelease(pixels);
    delete frame;
    _inUse--;
  }
}
@end

// ---- Node-API ------------------------------------------------------------------

static void releaseFrame(Frame *frame) {
  if (!frame->pixels) return;
  CVPixelBufferRelease(frame->pixels);
  frame->pixels = nullptr;
  [frame->owner frameReleased];
  frame->owner = nil;
}

static napi_value onRelease(napi_env env, napi_callback_info info) {
  void *data;
  napi_get_cb_info(env, info, nullptr, nullptr, nullptr, &data);
  releaseFrame(static_cast<Frame *>(data));
  return nullptr;
}

static void setNumber(napi_env env, napi_value object, const char *name, double value) {
  napi_value v;
  napi_create_double(env, value, &v);
  napi_set_named_property(env, object, name, v);
}

static void callFrame(napi_env env, napi_value callback, void *, void *data) {
  Frame *frame = static_cast<Frame *>(data);
  if (!env) {
    releaseFrame(frame);
    delete frame;
    return;
  }
  IOSurfaceRef surface = CVPixelBufferGetIOSurface(frame->pixels);
  napi_value object, buffer, release, undefined;
  napi_create_object(env, &object);
  napi_create_buffer_copy(env, sizeof(surface), &surface, nullptr, &buffer);
  napi_set_named_property(env, object, "surface", buffer);
  setNumber(env, object, "width", CVPixelBufferGetWidth(frame->pixels));
  setNumber(env, object, "height", CVPixelBufferGetHeight(frame->pixels));
  setNumber(env, object, "timestamp", frame->timestamp);
  napi_create_function(env, "release", NAPI_AUTO_LENGTH, onRelease, frame, &release);
  // Also covers a frame that JavaScript drops without releasing it.
  napi_add_finalizer(env, release, frame, [](napi_env, void *d, void *) {
    Frame *f = static_cast<Frame *>(d);
    releaseFrame(f);
    delete f;
  }, nullptr, nullptr);
  napi_set_named_property(env, object, "release", release);
  napi_get_undefined(env, &undefined);
  napi_call_function(env, undefined, callback, 1, &object, nullptr);
}

static void callEnd(napi_env env, napi_value callback, void *, void *data) {
  char *message = static_cast<char *>(data);
  if (env) {
    napi_value text, undefined;
    napi_create_string_utf8(env, message, NAPI_AUTO_LENGTH, &text);
    napi_get_undefined(env, &undefined);
    napi_call_function(env, undefined, callback, 1, &text, nullptr);
  }
  free(message);
}

static double numberOf(napi_env env, napi_value object, const char *name) {
  napi_value v;
  double n = 0;
  napi_get_named_property(env, object, name, &v);
  napi_get_value_double(env, v, &n);
  return n;
}

static NSSet<NSNumber *> *numbersOf(napi_env env, napi_value object, const char *name) {
  NSMutableSet *numbers = [NSMutableSet set];
  napi_value array;
  uint32_t length = 0;
  napi_get_named_property(env, object, name, &array);
  if (napi_get_array_length(env, array, &length) != napi_ok) return numbers;
  for (uint32_t i = 0; i < length; i++) {
    napi_value v;
    double n = 0;
    napi_get_element(env, array, i, &v);
    napi_get_value_double(env, v, &n);
    [numbers addObject:@((CGWindowID)n)];
  }
  return numbers;
}

static napi_value onStop(napi_env env, napi_callback_info info) {
  void *data;
  napi_get_cb_info(env, info, nullptr, nullptr, nullptr, &data);
  [(__bridge WindowCapture *)data stop];
  return nullptr;
}

static napi_value start(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3];
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  double scale = numberOf(env, argv[0], "scale");
  int fps = (int)numberOf(env, argv[0], "fps");
  CGWindowID window = (CGWindowID)numberOf(env, argv[0], "windowId");
  WindowCapture *capture = window != kCGNullWindowID
      ? [[WindowCapture alloc] initWithWindow:window scale:scale fps:fps]
      : [[WindowCapture alloc] initWithDisplay:(CGDirectDisplayID)numberOf(env, argv[0], "displayId")
                                        hidden:numbersOf(env, argv[0], "hiddenWindowIds")
                                         scale:scale
                                           fps:fps];
  napi_value name;
  napi_create_string_utf8(env, "kadr-window-capture", NAPI_AUTO_LENGTH, &name);
  napi_threadsafe_function frames = nullptr, ends = nullptr;
  if (argc < 3 ||
      napi_create_threadsafe_function(env, argv[1], nullptr, name, 0, 1, nullptr, nullptr, nullptr, callFrame, &frames) != napi_ok ||
      napi_create_threadsafe_function(env, argv[2], nullptr, name, 0, 1, nullptr, nullptr, nullptr, callEnd, &ends) != napi_ok) {
    napi_throw_type_error(env, nullptr, "start(options, onFrame, onEnd)");
    return nullptr;
  }
  napi_unref_threadsafe_function(env, frames);
  napi_unref_threadsafe_function(env, ends);
  napi_value stopWhenAsleep;
  bool sleep = false;
  if (napi_get_named_property(env, argv[0], "stopWhenAsleep", &stopWhenAsleep) == napi_ok) {
    napi_get_value_bool(env, stopWhenAsleep, &sleep);
  }
  capture.stopWhenAsleep = sleep;
  capture.frames = frames;
  capture.ends = ends;
  [capture start];

  napi_value stop;
  void *held = (void *)CFBridgingRetain(capture);
  napi_create_function(env, "stop", NAPI_AUTO_LENGTH, onStop, held, &stop);
  napi_add_finalizer(env, stop, held, [](napi_env, void *d, void *) { CFRelease(d); }, nullptr, nullptr);
  return stop;
}

static napi_value displayAsleep(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1], asleep;
  uint32_t display = 0;
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  napi_get_value_uint32(env, argv[0], &display);
  napi_get_boolean(env, CGDisplayIsAsleep(display), &asleep);
  return asleep;
}

NAPI_MODULE_INIT() {
  napi_value fn;
  napi_create_function(env, "start", NAPI_AUTO_LENGTH, start, nullptr, &fn);
  napi_set_named_property(env, exports, "start", fn);
  napi_create_function(env, "displayAsleep", NAPI_AUTO_LENGTH, displayAsleep, nullptr, &fn);
  napi_set_named_property(env, exports, "displayAsleep", fn);
  return exports;
}

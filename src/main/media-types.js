'use strict';
// Single source of truth for media extensions, MIME types, and save filters.

const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'tif', 'tiff', 'heic', 'heif'];
const VIDEO_EXTS = ['mp4', 'mov', 'm4v', 'webm', 'mkv', 'avi', 'ogv'];
const AUDIO_EXTS = ['m4a', 'mp3', 'wav'];

const IMAGE_EXT_SET = new Set(IMAGE_EXTS.map((ext) => `.${ext}`));
const VIDEO_EXT_SET = new Set(VIDEO_EXTS.map((ext) => `.${ext}`));
const DATA_EXT_SET = new Set([...IMAGE_EXTS, ...VIDEO_EXTS, ...AUDIO_EXTS].map((ext) => `.${ext}`));

const OPENABLE_RE = new RegExp(`\\.(${[...IMAGE_EXTS, ...VIDEO_EXTS].join('|')})$`, 'i');
const VIDEO_RE = new RegExp(`\\.(${VIDEO_EXTS.join('|')})$`, 'i');

const SAVE_EXT_FILTERS = {
  png: { name: 'PNG', extensions: ['png'] },
  jpg: { name: 'JPEG', extensions: ['jpg', 'jpeg'] },
  webp: { name: 'WebP', extensions: ['webp'] },
  gif: { name: 'GIF', extensions: ['gif'] },
  mp4: { name: 'MP4', extensions: ['mp4'] },
  webm: { name: 'WebM', extensions: ['webm'] },
};

const SAVE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'mp4', 'webm']);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.ogv': 'video/ogg',
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
};

module.exports = {
  IMAGE_EXTS,
  VIDEO_EXTS,
  AUDIO_EXTS,
  IMAGE_EXT_SET,
  VIDEO_EXT_SET,
  DATA_EXT_SET,
  OPENABLE_RE,
  VIDEO_RE,
  SAVE_EXT_FILTERS,
  SAVE_EXTS,
  MIME,
};

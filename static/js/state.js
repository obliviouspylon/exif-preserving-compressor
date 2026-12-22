// Shared application state.
import { savedEncoder } from './jpeg/encoder.js';

export const state = {
  currentView: 'upload', // 'upload' | 'wizard' | 'summary'
  files: [],
  currentIndex: 0,
  globalQuality: 82,
  jpegEncoder: savedEncoder() // 'browser' | 'mozjpeg', for new photos
  // Zoom and pan live in viewport.js, one state per current image.
};

// UI flags shared between modules. ES module bindings cannot be reassigned by
// importers, so shared mutable flags live on this object.
export const ui = {
  isToastDismissed: false
};

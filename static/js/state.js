// Shared application state.
export const state = {
  currentView: 'upload', // 'upload' | 'wizard' | 'summary'
  files: [],
  currentIndex: 0,
  globalQuality: 82
  // Zoom and pan live in viewport.js, one state per current image.
};

// UI flags shared between modules. ES module bindings cannot be reassigned by
// importers, so shared mutable flags live on this object.
export const ui = {
  isToastDismissed: false
};

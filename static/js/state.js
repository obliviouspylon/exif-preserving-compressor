// Shared application state.
export const state = {
  currentView: 'upload', // 'upload' | 'wizard' | 'summary'
  files: [],
  currentIndex: 0,
  globalQuality: 82,
  zoom: {
    scale: 1.0,
    panX: 0,
    panY: 0,
    isDragging: false,
    startX: 0,
    startY: 0,
    currentPanX: 0,
    currentPanY: 0
  }
};

// UI flags shared between modules. ES module bindings cannot be reassigned by
// importers, so shared mutable flags live on this object.
export const ui = {
  isToastDismissed: false
};

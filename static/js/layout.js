// ---------------------------------
// FLOATING HOTKEY LEGEND DRAWER
// ---------------------------------
const hotkeysToggle = document.getElementById('hotkeys-toggle');
const hotkeysDrawer = document.getElementById('hotkeys-drawer');

hotkeysToggle.addEventListener('click', (e) => {
  e.stopPropagation();
  hotkeysDrawer.classList.toggle('open');
});

// Close drawer if clicking outside
document.addEventListener('click', (e) => {
  if (!hotkeysDrawer.contains(e.target) && e.target !== hotkeysToggle) {
    hotkeysDrawer.classList.remove('open');
  }
});

// ---------------------------------
// WIZARD DYNAMIC LAYOUT TOGGLE
// ---------------------------------
const SVG_SIDEBAR = `
  <svg style="width:16px;height:16px;stroke:currentColor;fill:none" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
    <rect x="3" y="3" width="18" height="18" rx="2" stroke-width="2" />
    <line x1="9" y1="3" x2="9" y2="21" stroke-width="2" />
  </svg>
`;
const SVG_UNDERNEATH = `
  <svg style="width:16px;height:16px;stroke:currentColor;fill:none" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
    <rect x="3" y="3" width="18" height="18" rx="2" stroke-width="2" />
    <line x1="3" y1="15" x2="21" y2="15" stroke-width="2" />
  </svg>
`;

let currentLayout = localStorage.getItem('compressor-layout') || 'sidebar';
const wizardLayout = document.querySelector('.wizard-main-layout');
const layoutToggleBtn = document.getElementById('layout-toggle-btn');
const layoutToggleIcon = document.getElementById('layout-toggle-icon');
const layoutToggleText = document.getElementById('layout-toggle-text');

function applyLayout(layoutMode) {
  if (layoutMode === 'underneath') {
    wizardLayout.classList.remove('layout-sidebar');
    wizardLayout.classList.add('layout-underneath');
    layoutToggleIcon.innerHTML = SVG_UNDERNEATH;
    layoutToggleText.textContent = 'Layout: Filmstrip';
  } else {
    wizardLayout.classList.remove('layout-underneath');
    wizardLayout.classList.add('layout-sidebar');
    layoutToggleIcon.innerHTML = SVG_SIDEBAR;
    layoutToggleText.textContent = 'Layout: Sidebar';
  }
  localStorage.setItem('compressor-layout', layoutMode);
  currentLayout = layoutMode;
}

// Initialize layout toggle state
applyLayout(currentLayout);

export function scrollActiveItemIntoView() {
  const activeItem = document.querySelector('.filmstrip-item.active');
  if (!activeItem) return;
  const container = activeItem.parentElement;
  if (!container) return;

  const isHorizontal = (currentLayout === 'underneath' || window.innerWidth <= 900);
  if (isHorizontal) {
    const containerWidth = container.clientWidth;
    const itemWidth = activeItem.offsetWidth;
    const itemLeft = activeItem.offsetLeft;
    const scrollLeftTarget = itemLeft - (containerWidth / 2) + (itemWidth / 2);
    container.scrollTo({
      left: scrollLeftTarget,
      behavior: scrollBehavior()
    });
  } else {
    const containerHeight = container.clientHeight;
    const itemHeight = activeItem.offsetHeight;
    const itemTop = activeItem.offsetTop;
    const scrollTopTarget = itemTop - (containerHeight / 2) + (itemHeight / 2);
    container.scrollTo({
      top: scrollTopTarget,
      behavior: scrollBehavior()
    });
  }
}

function scrollBehavior() {
  return matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
}

layoutToggleBtn.addEventListener('click', () => {
  const nextLayout = currentLayout === 'sidebar' ? 'underneath' : 'sidebar';
  applyLayout(nextLayout);
  scrollActiveItemIntoView();
});

// ---------------------------------
// CONTAINER WIDTH TOGGLE
// ---------------------------------
let currentWidth = localStorage.getItem('compressor-width') || 'standard';
const widthToggleBtn = document.getElementById('width-toggle-btn');
const widthToggleText = document.getElementById('width-toggle-text');

function applyWidth(widthMode) {
  if (widthMode === 'wide') {
    document.documentElement.style.setProperty('--container-max-width', '1600px');
    widthToggleText.textContent = 'Width: Wide';
  } else if (widthMode === 'full') {
    document.documentElement.style.setProperty('--container-max-width', '100%');
    widthToggleText.textContent = 'Width: Full';
  } else {
    document.documentElement.style.setProperty('--container-max-width', '1200px');
    widthToggleText.textContent = 'Width: Standard';
  }
  localStorage.setItem('compressor-width', widthMode);
  currentWidth = widthMode;
}

// Initialize width
applyWidth(currentWidth);

widthToggleBtn.addEventListener('click', () => {
  let nextWidth;
  if (currentWidth === 'standard') nextWidth = 'wide';
  else if (currentWidth === 'wide') nextWidth = 'full';
  else nextWidth = 'standard';
  applyWidth(nextWidth);

  // Keep active items centered in case width shifts container sizes
  setTimeout(() => {
    scrollActiveItemIntoView();
  }, 360); // Wait for transition animation (0.35s) to complete
});

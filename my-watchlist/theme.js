// Afternoon or evening light. Loaded in <head> so the right palette is on the
// page before it first paints. With no choice saved, evening runs from 6pm to
// 6am; picking one with the toolbar button keeps it on this device.
(function () {
  const KEY = 'overlook_theme';

  function readChoice() {
    try {
      const v = localStorage.getItem(KEY);
      return v === 'evening' || v === 'afternoon' ? v : null;
    } catch (e) {
      return null;
    }
  }

  function byClock() {
    const h = new Date().getHours();
    return h >= 18 || h < 6 ? 'evening' : 'afternoon';
  }

  function current() {
    return readChoice() || byClock();
  }

  function syncButton(theme) {
    const label = document.getElementById('themeBtnLabel');
    const btn = document.getElementById('themeBtn');
    if (!label || !btn) return;
    // The button names the light you'd switch to
    label.textContent = theme === 'evening' ? 'Afternoon' : 'Evening';
    btn.setAttribute('aria-label', theme === 'evening' ? 'Switch to afternoon light' : 'Switch to evening light');
  }

  function apply(theme) {
    document.documentElement.classList.toggle('evening', theme === 'evening');
    syncButton(theme);
  }

  window.toggleTheme = function () {
    const next = current() === 'evening' ? 'afternoon' : 'evening';
    try {
      localStorage.setItem(KEY, next);
    } catch (e) {
      // Private windows can refuse storage; the switch still works until reload
    }
    apply(next);
  };

  apply(current());
  document.addEventListener('DOMContentLoaded', () => syncButton(current()));
})();

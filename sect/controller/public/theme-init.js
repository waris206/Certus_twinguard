// Runs synchronously before paint: apply the stored appearance so the page
// doesn't flash the wrong theme. Dark is the default (missing or 'dark');
// 'light' pins light; 'system' follows the OS via CSS. Kept in public/ because
// Next's app router does not execute inline beforeInteractive scripts.
try {
  var t = localStorage.getItem('sect-theme');
  document.documentElement.dataset.theme = t === 'light' || t === 'system' ? t : 'dark';
} catch (e) { document.documentElement.dataset.theme = 'dark'; }

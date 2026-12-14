const themeButtons = Array.from(document.querySelectorAll('.btn-theme-toggle'));

let currentTheme =
  window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
    ? 'dark'
    : 'light';

function applyTheme(nextTheme) {
  currentTheme = nextTheme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = currentTheme;

  const isDark = currentTheme === 'dark';
  for (const btn of themeButtons) {
    btn.setAttribute('aria-label', isDark ? 'Switch to light theme' : 'Switch to dark theme');
    btn.title = isDark ? 'Switch to light theme' : 'Switch to dark theme';
    const sun = btn.querySelector('.icon-theme-sun');
    const moon = btn.querySelector('.icon-theme-moon');
    if (sun) sun.hidden = !isDark;
    if (moon) moon.hidden = isDark;
  }
}

for (const btn of themeButtons) {
  btn.addEventListener('click', () => {
    applyTheme(currentTheme === 'dark' ? 'light' : 'dark');
  });
}

applyTheme(currentTheme);

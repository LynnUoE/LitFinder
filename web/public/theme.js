// Sets the theme on <html data-theme> before the page is drawn, so it never shows in the wrong
// one first: the theme the visitor chose in this browser, else the system's, which it then follows.
// index.html loads this ahead of the stylesheet (a file, not an inline script: the
// Content-Security-Policy allows scripts from this site only). src/lib/theme.ts stores the choice.
(function () {
  var media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null
  function apply() {
    var theme = null
    try {
      theme = JSON.parse(localStorage.getItem('litfinder_theme'))
    } catch {
      // Storage is blocked or the entry is damaged: the system's theme
    }
    if (theme !== 'light' && theme !== 'dark') theme = media && media.matches ? 'dark' : 'light'
    document.documentElement.setAttribute('data-theme', theme)
  }
  apply()
  if (media && media.addEventListener) media.addEventListener('change', apply)
})()

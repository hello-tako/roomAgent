/* global document, localStorage */
(function () {
  try {
    if (localStorage.getItem("kumiro:theme") === "dark") {
      document.documentElement.setAttribute("data-theme", "dark");
      var cs = document.querySelector('meta[name="color-scheme"]');
      if (cs) cs.setAttribute("content", "dark");
    }
  } catch {
    // Ignore storage access errors in restricted browsing contexts.
  }
})();

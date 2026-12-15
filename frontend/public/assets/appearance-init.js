(function () {
  var valid = function (value) { return value === "system" || value === "light" || value === "dark"; };
  var mode = window.__PARELLO_APPEARANCE_MODE__;
  if (!valid(mode)) mode = "system";

  var root = document.documentElement;
  var media = window.matchMedia("(prefers-color-scheme: dark)");
  function apply() {
    root.dataset.appearance = mode;
    root.dataset.colorScheme = mode === "system" ? (media.matches ? "dark" : "light") : mode;
  }
  window.__PARELLO_SET_APPEARANCE_MODE__ = function (next) {
    if (valid(next)) {
      mode = next;
      apply();
    }
  };
  media.addEventListener("change", apply);
  apply();
})();

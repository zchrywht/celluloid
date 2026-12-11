// Which version of the app this is. The phone version loads the lighter index (fewer roles, no studio zones or
// distributors), switches roles on and off instead of stepping them, and shows fewer people at once.

/** A phone: a touch screen whose short side is a phone's. ?mobile=1 or ?mobile=0 forces either version. */
export const MOBILE = (() => {
  const flag = new URLSearchParams(location.search).get("mobile");
  if (flag === "1" || flag === "0") return flag === "1";
  return matchMedia("(pointer: coarse)").matches && Math.min(screen.width, screen.height) <= 500;
})();
document.documentElement.classList.toggle("mobile", MOBILE);

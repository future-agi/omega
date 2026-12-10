// Whether this screen is used by touch first: a phone's width, or a touch screen as its main pointer (a tablet too).
// There a text box that takes the focus by itself opens the on-screen keyboard over the page, so none does; a tap does.

export function touchFirst(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(max-width: 599px), (pointer: coarse)").matches === true;
}

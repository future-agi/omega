import { connect } from "@fixture/alpha";
export { connect, Kind } from "@fixture/alpha";

/** Beta's own thing, built on {@link connect}. */
export function betaConnect(): string {
  return connect("beta");
}

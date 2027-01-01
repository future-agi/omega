/**
 * A surface with a thin rail at its left: code, whose rail is quiet, and what broke off, whose rail is red. Half a row of air stands above and
 * below, as on all surfaces; the rail stands beside the rows alone. No line is drawn round it.
 *
 * Nothing can be painted behind the side of a box in Ink. So the rail lies at the right end of its own column, and the surface begins in the
 * next one: there is no gap between the two.
 */
import { Box } from "ink";
import type { ReactNode } from "react";
import { rolesOf } from "../../theme.js";
import type { WithTheme } from "../../types.js";
import { AirRow } from "./AirRow.js";
import { fillOf, InWords, usePlace, type Fill } from "./place.js";

const RAIL = {
  topLeft: "",
  top: "",
  topRight: "",
  right: "",
  bottomRight: "",
  bottom: "",
  bottomLeft: "",
  left: "▕",
} as const;

export function RailCard({
  theme,
  columns,
  fill,
  rail,
  children,
}: WithTheme & {
  readonly columns?: number | undefined;
  /** A surface that is drawn: whoever has none lays its rows out alone. */
  readonly fill: Fill;
  /** The colour of the rail. */
  readonly rail: string;
  readonly children: ReactNode;
}) {
  const place = usePlace(columns);
  const ground = fillOf(rolesOf(theme), fill) ?? "";
  // The narrowest window has no column for it.
  const railCells = place.pad >= 2 ? 1 : 0;
  const air = { left: place.left + railCells, width: place.width - railCells, on: place.on };
  return (
    <Box flexDirection="column" flexShrink={0}>
      <AirRow theme={theme} place={air} fill={fill} isUpper />
      <Box
        flexDirection="column"
        flexShrink={0}
        marginLeft={place.left}
        width={place.width}
        {...(railCells === 0
          ? {}
          : {
              borderStyle: RAIL,
              borderTop: false,
              borderRight: false,
              borderBottom: false,
              borderLeftColor: rail,
            })}
        paddingLeft={place.pad - railCells}
        paddingRight={place.pad}
        backgroundColor={ground}
      >
        <InWords columns={place.columns} on={fill}>
          {children}
        </InWords>
      </Box>
      <AirRow theme={theme} place={air} fill={fill} />
    </Box>
  );
}

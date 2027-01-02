/** The doors to the board of the agents and to its line in the chat: both are loaded when they are needed, never with the start of the chat. */
import { Box } from "ink";
import { laterScreen } from "../later-screen.js";
import type { MotionLevel } from "../motion.js";
import type { TeamEffect } from "../team-keys.js";
import type { TeamBoardModel } from "../team-rows.js";
import type { WithTheme } from "../types.js";
import type { TeamPlace } from "../use-team-board.js";

export interface TeamBoardProps extends WithTheme {
  readonly board: TeamBoardModel;
  /** Outlives this component. */
  readonly view: Pick<TeamPlace, "current"> & Partial<TeamPlace>;
  /** Of the window. */
  readonly columns: number;
  readonly rows: number;
  /** The rows of the board when it does not have the whole window: it is always as high as this, and the message box stands below it. */
  readonly height?: number;
  /** Rows of the window above it. */
  readonly top?: number;
  readonly model?: string;
  readonly others: number;
  /** Helpers of other teams that work now. */
  readonly elsewhere: () => number;
  /** How much of its file is read, while that goes on. */
  readonly part: () => number | undefined;
  readonly controls: () => boolean;
  readonly motion?: MotionLevel;
  readonly onEffect: (effect: TeamEffect) => void;
}

const chatLine = laterScreen(() =>
  import("./TeamChatLine.js").then(({ TeamChatLine: Line }) => Line),
);
export const TeamChatLine = chatLine.Screen;

const teamPages = laterScreen(() =>
  import("./TeamBoardScreen.js").then(({ TeamBoardScreen }) => TeamBoardScreen),
);
export const loadTeamPages = (): void => void teamPages.load();

/** The pages of the jobs, and the board below them. It has its height from the first picture on, so nothing below it moves. */
export function TeamBoard(props: TeamBoardProps) {
  const { rows, height } = props;
  return (
    <Box flexDirection="column" height={Math.max(4, height ?? rows - 1)} overflow="hidden">
      <teamPages.Screen {...props} />
    </Box>
  );
}

const swarmTreeSidebar = laterScreen(() =>
  import("./SocietyLiveCard.js").then(({ SwarmTreeSidebar: Sidebar }) => Sidebar),
);
export const SwarmTreeSidebarScreen = swarmTreeSidebar.Screen;
export const loadSwarmTreeSidebar = (): void => void swarmTreeSidebar.load();

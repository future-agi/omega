/** Opens the review queue of `omega society review` in the terminal, on its own, and resolves once it is closed. */
import { render } from "ink";
import type { SocietyReviewScreenInput } from "../../society-review-command.js";
import { SocietyReviewPanel } from "./components/SocietyReviewPanel.js";
import { defaultTuiTheme } from "./theme.js";

export async function openSocietyReviewScreen({
  review,
  decide,
}: SocietyReviewScreenInput): Promise<void> {
  const screen = render(
    <SocietyReviewPanel
      theme={defaultTuiTheme}
      review={review}
      decide={decide}
      viewportRows={Math.max(8, (process.stdout.rows ?? 24) - 8)}
      onClose={() => screen.unmount()}
    />,
    { exitOnCtrlC: false },
  );
  await screen.waitUntilExit();
}

import { useState, type ReactElement } from "react";
import { routeHash, type GraphRoute } from "../router/routes.js";
import { stepLink } from "../router/step-link.js";

type Props = { readonly route: GraphRoute; readonly children: (copy: () => void) => ReactElement };

/** A new selection retires both its feedback and any pending clipboard result. */
export function StepLink({ route, children }: Props): ReactElement {
  return <CopyStepLink key={routeHash(route)} route={route}>{children}</CopyStepLink>;
}

function CopyStepLink({ route, children }: Props): ReactElement {
  const [result, setResult] = useState<{ readonly link: string; readonly copied: boolean }>();
  const copy = async () => {
    const link = stepLink(window.location.href, route);
    try {
      await navigator.clipboard.writeText(link);
      setResult({ link, copied: true });
    } catch {
      setResult({ link, copied: false });
    }
  };
  return (
    <>
      {children(() => { void copy(); })}
      {result !== undefined && <span className="step-link">
        {result.copied === true && <span className="quiet" role="status">Link copied</span>}
        {result.copied === false && <label className="step-link-fallback">
          <span role="status">Copy this link manually</span>
          <input aria-label="Link to this step" data-testid="step-link-fallback" readOnly value={result.link}
            onFocus={(event) => event.currentTarget.select()} />
        </label>}
      </span>}
    </>
  );
}

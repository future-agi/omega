// The only decision display-to-React boundary. No projection occurs here: each field already owns its policy.
import { forwardRef, type ComponentPropsWithoutRef, type ReactElement } from "react";
import { PanelFrame } from "../run/PanelFrame.js";
import { AnswerView } from "../story/AnswerView.js";
import { displayItems, type DisplayContent, type RawZone } from "./display-safe.js";

function joined(value: DisplayContent): string { return displayItems(value).map((part) => part.text).join(""); }
export function Text({ value }: { readonly value: DisplayContent }): ReactElement { return <>{joined(value)}</>; }
type SafeFields = {
  readonly title?: DisplayContent | undefined;
  readonly "aria-label"?: DisplayContent | undefined;
  readonly "aria-description"?: DisplayContent | undefined;
  readonly "aria-valuetext"?: DisplayContent | undefined;
  readonly placeholder?: DisplayContent | undefined;
  readonly alt?: DisplayContent | undefined;
};
type Safe<P> = Omit<P, keyof SafeFields | "dangerouslySetInnerHTML"> & SafeFields;
function attributes<P extends SafeFields>(props: P) {
  const { title, "aria-label": label, "aria-description": description, "aria-valuetext": valueText, placeholder, alt, ...rest } = props;
  return { ...rest,
    ...(title === undefined ? {} : { title: joined(title) }),
    ...(label === undefined ? {} : { "aria-label": joined(label) }),
    ...(description === undefined ? {} : { "aria-description": joined(description) }),
    ...(valueText === undefined ? {} : { "aria-valuetext": joined(valueText) }),
    ...(placeholder === undefined ? {} : { placeholder: joined(placeholder) }),
    ...(alt === undefined ? {} : { alt: joined(alt) })
  };
}
export const DisplayDiv = forwardRef<HTMLDivElement, Safe<ComponentPropsWithoutRef<"div">>>((props, ref) => <div {...attributes(props)} ref={ref} />);
// Existing prior-value preview limit belongs to the output, after per-field projection. It never makes another brand.
function clipped(text: string): string {
  if (text.length <= 120) return text;
  const end = text.charCodeAt(118) >= 0xd800 && text.charCodeAt(118) <= 0xdbff && text.charCodeAt(119) >= 0xdc00 && text.charCodeAt(119) <= 0xdfff ? 118 : 119;
  return text.slice(0, end) + "…";
}
export function DisplayCode({ prior, ...props }: Safe<ComponentPropsWithoutRef<"code">> & { readonly prior?: DisplayContent }): ReactElement {
  const rest = attributes(props);
  return <code {...rest} {...(prior === undefined ? {} : { title: "Was: " + clipped(joined(prior)) })} />;
}
type Editable<P> = Omit<Safe<P>, "value" | "defaultValue"> & { readonly value?: RawZone<string, "editable"> };
export function DisplayOption({ value, ...props }: Editable<ComponentPropsWithoutRef<"option">>): ReactElement {
  return <option {...attributes(props)} {...(value === undefined ? {} : { value: value.value })} />;
}
export function RawLink({ href, ...props }: Omit<Safe<ComponentPropsWithoutRef<"a">>, "href"> & { readonly href: RawZone<string, "navigation"> }): ReactElement {
  return <a {...attributes(props)} href={href.value} />;
}
export function DisplayPanelFrame({ title, ...props }: Omit<ComponentPropsWithoutRef<typeof PanelFrame>, "title"> & { readonly title: DisplayContent }): ReactElement {
  return <PanelFrame {...props} title={<Text value={title} />} />;
}
/** Existing c2.6 exclusion: the approval BODY is original evidence, not a decision-label sink.
 * The heading is projected. This explicit raw adapter does not claim to sanitize AnswerView's body. */
export function DisplayAnswer({ agent, output }: { readonly agent: DisplayContent; readonly output: RawZone<unknown, "payload"> }): ReactElement | null {
  return <AnswerView agent={joined(agent)} output={output.value} />;
}

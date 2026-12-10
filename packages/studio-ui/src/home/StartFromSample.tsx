// "Start from a sample" on the empty project (STUDIO-10X §6.2.1): one concern, the data. It reads the samples omega dev
// can create here (only when it advertises them; rule 5: otherwise there is no card) and creates the one chosen once the
// person pressed Create. Advertised catalogs keep their slot while loading, on failure (with retry), or when empty;
// reconnecting still re-reads them via epoch. The view is StartSampleCard.tsx.

import { useEffect, useState, type ReactElement } from "react";
import {
  createStudioSample, getStudioSamples, STUDIO_SAMPLES_CAPABILITY, type StudioSampleCreated, type StudioSampleList
} from "@omega/studio-protocol/client";
import { useConnection, useLive } from "../connection/ConnectionProvider.js";
import { StartSampleCard, StartSampleNotice, type StartSamplePhase } from "./StartSampleCard.js";

type SampleRead =
  | { readonly state: "loading" }
  | { readonly state: "failed"; readonly message: string }
  | { readonly state: "ready"; readonly list: StudioSampleList };

export function StartFromSample({ project }: { readonly project: string }): ReactElement | null {
  const { connection, epoch } = useConnection();
  const live = useLive();
  const able = connection.info?.capabilities.includes(STUDIO_SAMPLES_CAPABILITY) === true;
  const [read, setRead] = useState<SampleRead>({ state: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [phase, setPhase] = useState<StartSamplePhase>("idle");
  const [created, setCreated] = useState<StudioSampleCreated | undefined>();
  const [problem, setProblem] = useState<string | undefined>();
  useEffect(() => {
    if (!able) return;
    let stale = false;
    setRead({ state: "loading" });
    connection.call((api) => getStudioSamples(api)).then(
      (list) => { if (!stale) setRead({ state: "ready", list }); },
      (error: unknown) => { if (!stale) setRead({ state: "failed", message: error instanceof Error ? error.message : String(error) }); }
    );
    return () => { stale = true; };
  }, [able, connection, epoch, attempt]);
  if (!able) return null;
  if (read.state !== "ready") {
    return <StartSampleNotice state={read.state} message={read.state === "failed" ? read.message : undefined} live={live} onRetry={() => {
      setRead({ state: "loading" });
      setAttempt((value) => value + 1);
    }} />;
  }
  const list = read.list;
  const sample = list.samples[0];
  const create = async () => {
    if (sample === undefined || phase === "creating") return;
    setPhase("creating");
    setProblem(undefined);
    try {
      setCreated(await connection.call((api) => createStudioSample(api, { sample: sample.id })));
      setPhase("created");
    } catch (error) {
      setPhase("asking");
      setProblem(error instanceof Error ? error.message : String(error));
    }
  };
  return (
    <StartSampleCard list={list} project={project} phase={phase} created={created} problem={problem} live={live}
      onAsk={() => { setProblem(undefined); setPhase("asking"); }} onCreate={() => void create()} onCancel={() => { setProblem(undefined); setPhase("idle"); }} />
  );
}

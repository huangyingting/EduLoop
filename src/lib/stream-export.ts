import { errorLogMetadata } from "./logging";

export const EXPORT_PAGE_SIZE = 250;

type ExportEntry = { cursor: string; value: unknown };
export type ExportSection = {
  name: string;
  load: (cursor: string | null) => Promise<ExportEntry[]>;
};

async function* sectionedObject(metadata: Record<string, unknown>, sections: ExportSection[]): AsyncGenerator<string> {
  const serialized = JSON.stringify(metadata);
  yield serialized.slice(0, -1);
  let separator = serialized === "{}" ? "" : ",";
  for (const section of sections) {
    yield `${separator}${JSON.stringify(section.name)}:[`;
    separator = ",";
    let first = true;
    let cursor: string | null = null;
    while (true) {
      const page = await section.load(cursor);
      for (const entry of page) {
        yield `${first ? "" : ","}${JSON.stringify(entry.value) ?? "null"}`;
        first = false;
      }
      if (page.length < EXPORT_PAGE_SIZE) break;
      cursor = page.at(-1)?.cursor ?? null;
      if (!cursor) break;
    }
    yield "]";
  }
  yield "}";
}

export function streamExport(
  exportedAt: Date,
  account: Record<string, unknown>,
  accountSections: ExportSection[],
  learner: Record<string, unknown> | null,
  learnerSections: ExportSection[],
  childLearners: Array<{ metadata: Record<string, unknown>; sections: ExportSection[] }>,
) {
  async function* generate() {
    const header = JSON.stringify({
      format: "EduLoop account export",
      version: 3,
      exportedAt: exportedAt.toISOString(),
    });
    yield `${header.slice(0, -1)},"account":`;
    yield* sectionedObject(account, accountSections);
    yield ",\"learner\":";
    if (learner) yield* sectionedObject(learner, learnerSections);
    else yield "null";
    yield ",\"childLearners\":[";
    for (const [index, child] of childLearners.entries()) {
      if (index) yield ",";
      yield* sectionedObject(child.metadata, child.sections);
    }
    yield "]}";
  }

  const encoder = new TextEncoder();
  const chunks = generate();
  let cancelled = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await chunks.next();
        if (cancelled) return;
        if (next.done) controller.close();
        else controller.enqueue(encoder.encode(next.value));
      } catch (error) {
        if (cancelled) return;
        console.error(JSON.stringify({
          level: "error",
          event: "learner_export_stream_failed",
          ...errorLogMetadata(error),
        }));
        controller.error(error);
      }
    },
    async cancel() {
      cancelled = true;
      await chunks.return(undefined);
    },
  });
}

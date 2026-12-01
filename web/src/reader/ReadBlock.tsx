// The daily session's "read" block: the next sitting of the book, read in the app. Finishing it
// marks the block done, which marks the sitting read and its concepts studied.
import { useEffect, useState } from "react";
import { Spinner } from "../components/controls";
import { useAsync } from "../lib/hooks";
import { BlockError, BlockHead, BlockProps, useBlockDone } from "../session/common";
import { api, type ReaderUnit } from "../api";
import { unitFacts, UnitView } from "./UnitView";

export function ReadBlock(props: BlockProps) {
  const { session, block } = props;
  const unitId = block.unit_id as number;
  const loaded = useAsync(() => api.readerUnit(unitId), [unitId]);
  const [unit, setUnit] = useState<ReaderUnit | null>(null);
  const { done, busy } = useBlockDone(props);
  useEffect(() => {
    if (loaded.data) setUnit(loaded.data);
  }, [loaded.data]);

  // The section's title is known from the block before the text arrives.
  const title = unit?.title ?? block.unit_title ?? null;
  const head = (
    <BlockHead
      detail={
        title && (
          <span className="reader-block-head" data-testid="read-block-head">
            <b>{title}</b>
            {unit && <span> · {unitFacts(unit)}</span>}
          </span>
        )
      }
    />
  );
  if (!unit) {
    if (loaded.error) return <BlockError error={loaded.error} what="this section of the book" onRetry={loaded.reload} onSkip={() => void done(0).catch(() => undefined)} busy={busy} />;
    return (
      <>
        {head}
        <Spinner label="Loading the book's text…" />
      </>
    );
  }
  return (
    <>
      {head}
      <UnitView unit={unit} onUnit={setUnit} sessionId={session.session_id} bookId={session.book_id} head={false} finishLabel="Finished reading" onFinish={(seconds) => done(seconds)} />
    </>
  );
}

import { useEffect, useRef, useState } from "react";
import { requestJson } from "../api/kumiro";
import { useAction, useRead, useText } from "./common";

type Region = { id: string; text: string };
type Version = {
  version: number;
  sha256: string;
  actor_id: string;
  review: null | "PASS" | "FAIL" | "REVISION_REQUIRED";
  approved_by: string | null;
};
type Item = { id: string; title: string; canonical_version: number; seq: number };
type Artifact = Item & {
  regions: Region[];
  versions: Version[];
  proposals: { id: string; before: string; after: string; status: string }[];
};
type Props = { base: string; user: string };

export function useArtifacts(base: string, interval: number) {
  return useRead(() => requestJson<{ artifacts: Item[] }>(base), interval);
}

export default function Artifacts({
  base,
  user,
  list,
}: Props & { list: ReturnType<typeof useArtifacts> }) {
  const t = useText();
  const items = list.data?.artifacts;
  return (
    <>
      <h2>
        {t("Sản phẩm", "Artifacts")}
        <small>{items?.length}</small>
      </h2>
      {list.notice}
      {items?.length === 0 && <p>{t("Chưa có sản phẩm", "No artifacts yet")}</p>}
      {items?.map((a, i) => (
        <Entry
          key={a.id}
          base={`${base}/${encodeURIComponent(a.id)}`}
          item={a}
          user={user}
          first={i === 0}
        />
      ))}
    </>
  );
}

function Entry({ base, user, item, first }: Props & { item: Item; first: boolean }) {
  const [open, toggle] = useState(first);
  const t = useText();
  return (
    <details className="artifact-entry" open={open} onToggle={(e) => toggle(e.currentTarget.open)}>
      <summary>
        <span className="artifact-title">{item.title}</span>
        <span className="artifact-ver">
          {item.canonical_version
            ? `${t("Bản", "Version")} ${item.canonical_version}`
            : t("Bản nháp", "Draft")}
        </span>
      </summary>
      {open && (
        <div className="artifact-body">
          <Document item={item} base={base} user={user} />
        </div>
      )}
    </details>
  );
}

function Document({ base, user, item }: Props & { item: Item }) {
  const t = useText();
  const { data, notice, refresh, failed } = useRead(() =>
    requestJson<{ artifact: Artifact }>(base),
  );
  // Proposals and reviews can change without advancing the draft sequence. Revalidate
  // open documents on each fresh list result without losing in-progress feedback.
  const previous = useRef(item);
  useEffect(() => {
    if (previous.current !== item) refresh();
    previous.current = item;
  }, [item]);
  const action = useAction();
  const a = data?.artifact;
  if (!a || failed) return notice;
  const n = a.canonical_version;
  const version = a.versions.find((v) => v.version === n);
  return (
    <>
      <small className="artifact-label">{t("Bản đang sửa", "Working draft")}</small>
      {a.regions.map((r) => (
        <p key={r.id}>{r.text}</p>
      ))}
      {a.proposals
        .filter((p) => p.status === "pending")
        .map((p) => (
          <div key={p.id} className="review proposal-card">
            <div className="diff-well">
              <del>{p.before}</del> <ins>{p.after}</ins>
            </div>
            <div className="decisions">
              {["accept", "reject"].map((decision) => (
                <button
                  key={decision}
                  className="inline"
                  disabled={action.busy}
                  onClick={() =>
                    void action.run(async () => {
                      await requestJson(`${base}/proposals/${encodeURIComponent(p.id)}/decision`, {
                        method: "POST",
                        body: { decision },
                      });
                      refresh();
                    })
                  }
                >
                  {decision === "accept" ? t("Chấp nhận", "Accept") : t("Từ chối", "Reject")}
                </button>
              ))}
            </div>
          </div>
        ))}
      {action.notice}
      {n > 0 && (
        <Review
          key={`${n}:${version?.review}:${version?.approved_by}`}
          base={`${base}/versions/${n}`}
          user={user}
        />
      )}
    </>
  );
}

function Review({ base, user }: Props) {
  const t = useText();
  const snapshot = useRead(() => requestJson<{ version: Version; regions: Region[] }>(base));
  const { busy, notice, run, setError } = useAction();
  const [result, save] = useState<Version>();
  const [editing, edit] = useState(false);
  const [note, write] = useState("");
  const v = result ?? snapshot.data?.version;
  if (!v) return snapshot.notice;
  const post = (route: string, body: unknown) =>
    void run(async () => {
      const { version } = await requestJson<{ version: Version }>(`${base}/${route}`, {
        method: "POST",
        body,
      });
      save(version);
      edit(false);
    });
  function review(verdict: string) {
    const comment = note.trim();
    if (!comment && verdict !== "PASS")
      return setError(t("Hãy ghi rõ nội dung cần sửa.", "Describe the change you need first."));
    post("review", { verdict, ...(comment && { comment }) });
  }
  const verdicts = {
    PASS: t("Đạt", "Passed"),
    FAIL: t("Không đạt", "Failed"),
    REVISION_REQUIRED: t("Cần sửa", "Changes requested"),
  };
  return (
    <div className="review">
      <small className={v.approved_by ? "live" : "busy"} role="status">
        {t("Bản", "Version")} {v.version} ·{" "}
        {v.approved_by
          ? t("Đã duyệt", "Approved")
          : v.review
            ? verdicts[v.review]
            : t("Chờ duyệt", "Pending review")}
      </small>
      {snapshot.data?.regions.map((r) => (
        <p key={r.id}>{r.text}</p>
      ))}
      {notice}
      {!v.approved_by &&
        (v.actor_id === user ? (
          <small>{t("Cần người khác xem xét.", "Another reviewer is required.")}</small>
        ) : v.review === "PASS" ? (
          <button
            className="button approve"
            disabled={busy}
            onClick={() => post("approve", { sha256: v.sha256 })}
          >
            {t("Duyệt bản này", "Approve version")}
          </button>
        ) : !editing ? (
          <button className="inline start" onClick={() => edit(true)}>
            {t("Xem xét", "Review")}
          </button>
        ) : (
          <>
            <label>
              {t("Góp ý cho agent", "Feedback for the agent")}
              <textarea
                rows={2}
                value={note}
                maxLength={400}
                onChange={(e) => write(e.target.value)}
              />
            </label>
            <div className="decisions">
              <button className="button pass" disabled={busy} onClick={() => review("PASS")}>
                {t("Đạt", "Pass review")}
              </button>
              <button
                className="button light changes"
                disabled={busy}
                onClick={() => review("REVISION_REQUIRED")}
              >
                {t("Yêu cầu sửa", "Request changes")}
              </button>
            </div>
            <button
              className="inline"
              disabled={busy}
              onClick={() => {
                edit(false);
                setError("");
              }}
            >
              {t("Hủy", "Cancel")}
            </button>
          </>
        ))}
    </div>
  );
}

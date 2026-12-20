import { fountain, isId, specialistRegions } from "@ai-company/domain";
import { type ApiApp, roomAccess } from "./room-access";
import { readArtifactVersion } from "./room-artifacts";

export function registerSpecialistRoutes(app: ApiApp) {
  const base = "/orgs/:orgId/rooms/:roomId/ops/artifacts/:id/versions/:version";
  for (const view of ["fountain", "board", "calendar"]) {
    app.get(`${base}/${view}`, async (c) => {
      const actor = await roomAccess(c, "artifact.read");
      if (actor instanceof Response) return actor;
      c.header("Cache-Control", "private, no-store");
      const { id, version } = c.req.param();
      const missing = () => c.json({ error: { code: "NOT_FOUND" } }, 404);
      if (!id || !isId(id, "art") || !version || !/^[1-9]\d{0,8}$/.test(version)) return missing();
      const snapshot = await readArtifactVersion(c.env, actor, id, Number(version));
      if (!snapshot) return missing();
      const { title, version: v, type, regions, cards, publications } = snapshot;
      const parsed = specialistRegions(type, regions);
      const approved = !!v.approved_by && v.review === "PASS";
      if (view === "fountain" && parsed?.type === "screenwriting") {
        if (!approved) return c.json({ error: { code: "APPROVAL_REQUIRED" } }, 409);
        c.header("Content-Disposition", `attachment; filename="${id}-v${version}.fountain"`);
        c.header("X-Artifact-Version", version);
        c.header("X-Snapshot-Sha256", v.sha256);
        return c.text(fountain(title, parsed.scenes));
      }
      if (view === "board" && cards) return c.json({ title, version: v, cards });
      if (view !== "calendar" || parsed?.type !== "content") return missing();
      const channel = c.req.query("channel");
      const posts = parsed.posts
        .filter((p) => channel === undefined || p.channel === channel)
        .sort((a, b) => Date.parse(a.scheduled_at) - Date.parse(b.scheduled_at))
        .map((p) => {
          const publication = publications?.find((r) => r.region_id === p.region_id);
          return {
            ...p,
            status: publication ? "published" : approved ? "approved" : "draft",
            publication,
          };
        });
      return c.json({ title, version: v, destination: "local", posts });
    });
  }
}

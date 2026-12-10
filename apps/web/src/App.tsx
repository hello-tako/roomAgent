import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { NavLink, Navigate, Route, Routes, useNavigate, useParams } from "react-router-dom";
import {
  bootstrapLocalFixture,
  createHumanSession,
  createRoom,
  fetchMe,
  listAccessOrganizations,
  listEmployees,
  listRooms,
} from "./api";
import { JoinCodeModal } from "./components/JoinCodeModal";
import { RoomTimeline } from "./components/RoomTimeline";
import { TaskBoard } from "./components/TaskBoard";
import {
  clearHuman,
  getHuman,
  humanExpired,
  setHuman,
  subscribe,
  type HumanSession,
} from "./session";

const LOCAL_FIXTURE = import.meta.env.VITE_LOCAL_FIXTURE === "true";

function useHumanSession(): HumanSession | null {
  const [session, setSession] = useState<HumanSession | null>(() => getHuman());
  useEffect(() => subscribe(() => setSession(getHuman())), []);
  return session && !humanExpired(session) ? session : null;
}

export function App() {
  const session = useHumanSession();

  if (!session) {
    return <AuthGate />;
  }

  return <ConsoleShell session={session} />;
}

function AuthGate() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [orgs, setOrgs] = useState<Array<{ id: string; name: string; status: string }>>([]);

  useEffect(() => {
    if (LOCAL_FIXTURE) {
      let active = true;
      setBusy(true);
      bootstrapLocalFixture()
        .then((res) => {
          if (!active) return;
          setHuman({
            orgId: res.organization.id,
            token: res.human.token,
            expiresAt: res.human.expires_at,
            displayName: res.human.display_name,
          });
        })
        .catch((err: unknown) => {
          if (!active) return;
          setError(err instanceof Error ? err.message : "Local fixture bootstrap failed.");
        })
        .finally(() => {
          if (active) setBusy(false);
        });
      return () => {
        active = false;
      };
    }

    listAccessOrganizations()
      .then((res) => setOrgs(res.organizations))
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : "Could not load Cloudflare Access orgs.");
      });
    return undefined;
  }, []);

  async function signInLocal() {
    setBusy(true);
    setError(null);
    try {
      const res = await bootstrapLocalFixture();
      setHuman({
        orgId: res.organization.id,
        token: res.human.token,
        expiresAt: res.human.expires_at,
        displayName: res.human.display_name,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Local fixture bootstrap failed.");
    } finally {
      setBusy(false);
    }
  }

  async function signInAccess(orgId: string) {
    setBusy(true);
    setError(null);
    try {
      const created = await createHumanSession(orgId);
      setHuman({
        orgId,
        token: created.token,
        expiresAt: created.expires_at,
        displayName: "Operator",
      });
      const me = await fetchMe(orgId);
      setHuman({
        orgId,
        token: created.token,
        expiresAt: created.expires_at,
        displayName: me.display_name,
      });
    } catch (err) {
      clearHuman();
      setError(err instanceof Error ? err.message : "Sign-in failed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-screen stack">
      <h2 style={{ margin: 0 }}>RoomAgent Operator Console</h2>
      <div className="meta-text">
        {LOCAL_FIXTURE
          ? "Local fixture mode (bearer stays strictly in module memory)."
          : "Sign in with your Cloudflare Access organization."}
      </div>
      {error && <div className="error-banner">{error}</div>}
      {LOCAL_FIXTURE ? (
        <button
          type="button"
          className="primary"
          disabled={busy}
          onClick={() => void signInLocal()}
        >
          {busy ? "Bootstrapping local demo..." : "Enter local demo"}
        </button>
      ) : (
        <div className="stack">
          {orgs.length === 0 ? (
            <div className="meta-text">No organizations available for this Access identity.</div>
          ) : (
            orgs.map((org) => (
              <button
                key={org.id}
                type="button"
                className="primary"
                disabled={busy}
                onClick={() => void signInAccess(org.id)}
              >
                Sign in to {org.name}
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
}

function ConsoleShell({ session }: { session: HumanSession }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [newRoomName, setNewRoomName] = useState("");
  const [joinOpen, setJoinOpen] = useState(false);

  const meQuery = useQuery({
    queryKey: ["me", session.orgId],
    queryFn: () => fetchMe(session.orgId),
  });

  const roomsQuery = useQuery({
    queryKey: ["rooms", session.orgId],
    queryFn: () => listRooms(session.orgId),
  });

  const employeesQuery = useQuery({
    queryKey: ["employees", session.orgId],
    queryFn: () => listEmployees(session.orgId),
  });

  const createRoomMutation = useMutation({
    mutationFn: (name: string) => createRoom(session.orgId, name, null),
    onSuccess: (created) => {
      setNewRoomName("");
      void queryClient.invalidateQueries({ queryKey: ["rooms", session.orgId] });
      void navigate(`/rooms/${created.id}`);
    },
  });

  const rooms = roomsQuery.data?.items ?? [];
  const employees = employeesQuery.data?.items ?? [];

  return (
    <div className="shell">
      <aside className="sidebar">
        <div>
          <div className="brand">
            <span>{meQuery.data?.organization.name ?? "RoomAgent"}</span>
          </div>
          <div className="meta-text">{meQuery.data?.display_name ?? session.displayName}</div>
        </div>

        <button type="button" className="primary" onClick={() => setJoinOpen(true)}>
          Generate join code
        </button>

        <div className="stack" style={{ gap: 6 }}>
          <div className="meta-text">Rooms ({rooms.length})</div>
          <ul className="room-list">
            {rooms.map((room) => (
              <li key={room.id}>
                <NavLink
                  to={`/rooms/${room.id}`}
                  className={({ isActive }) => `room-link ${isActive ? "active" : ""}`}
                >
                  # {room.name}
                </NavLink>
              </li>
            ))}
          </ul>
        </div>

        <form
          className="stack"
          style={{ gap: 6 }}
          onSubmit={(e) => {
            e.preventDefault();
            if (newRoomName.trim()) {
              createRoomMutation.mutate(newRoomName.trim());
            }
          }}
        >
          <input
            type="text"
            placeholder="New room name"
            value={newRoomName}
            onChange={(e) => setNewRoomName(e.target.value)}
            aria-label="New room name"
          />
          <button type="submit" disabled={createRoomMutation.isPending || !newRoomName.trim()}>
            Create room
          </button>
          {createRoomMutation.error && (
            <div className="error-banner">
              {createRoomMutation.error instanceof Error
                ? createRoomMutation.error.message
                : "Could not create room."}
            </div>
          )}
        </form>

        <div style={{ marginTop: "auto" }}>
          <button type="button" onClick={() => clearHuman()}>
            Sign out
          </button>
        </div>
      </aside>

      <main className="main">
        <Routes>
          <Route
            path="/"
            element={
              rooms[0] ? (
                <Navigate to={`/rooms/${rooms[0].id}`} replace />
              ) : (
                <div className="content meta-text">Create or select a room to begin.</div>
              )
            }
          />
          <Route
            path="/rooms/:roomId"
            element={
              <RoomWorkspace
                orgId={session.orgId}
                employees={employees}
                canApproveArtifacts={
                  meQuery.data?.permissions.includes("artifact.approve") ?? false
                }
                onOpenJoin={() => setJoinOpen(true)}
              />
            }
          />
        </Routes>
      </main>

      {joinOpen && (
        <JoinCodeModalRoute
          orgId={session.orgId}
          employees={employees}
          onClose={() => setJoinOpen(false)}
          onMemberAdded={() => {
            void queryClient.invalidateQueries({ queryKey: ["room", session.orgId] });
          }}
        />
      )}
    </div>
  );
}

function JoinCodeModalRoute({
  orgId,
  employees,
  onClose,
  onMemberAdded,
}: {
  orgId: string;
  employees: Array<{
    id: string;
    display_name: string;
    status: string;
    created_at: string;
    online: boolean;
  }>;
  onClose: () => void;
  onMemberAdded: () => void;
}) {
  const match = window.location.pathname.match(/^\/rooms\/([^/]+)/);
  const roomId = match?.[1] ?? null;
  return (
    <JoinCodeModal
      orgId={orgId}
      roomId={roomId}
      employees={employees}
      onClose={onClose}
      onMemberAdded={onMemberAdded}
    />
  );
}

function RoomWorkspace({
  orgId,
  employees,
  canApproveArtifacts,
  onOpenJoin,
}: {
  orgId: string;
  canApproveArtifacts: boolean;
  employees: Array<{
    id: string;
    display_name: string;
    status: string;
    created_at: string;
    online: boolean;
  }>;
  onOpenJoin: () => void;
}) {
  const { roomId } = useParams();
  const [tab, setTab] = useState<"timeline" | "tasks">("timeline");

  if (!roomId) {
    return null;
  }

  return (
    <>
      <header className="topbar">
        <div className="tabs">
          <button
            type="button"
            className={`tab-btn ${tab === "timeline" ? "active" : ""}`}
            onClick={() => setTab("timeline")}
          >
            Timeline & Controls
          </button>
          <button
            type="button"
            className={`tab-btn ${tab === "tasks" ? "active" : ""}`}
            onClick={() => setTab("tasks")}
          >
            Tasks & Approvals
          </button>
        </div>
        <button type="button" onClick={onOpenJoin}>
          Invite agent (join code)
        </button>
      </header>

      <section className="content">
        {tab === "timeline" ? (
          <RoomTimeline orgId={orgId} roomId={roomId} />
        ) : (
          <TaskBoard
            orgId={orgId}
            roomId={roomId}
            employees={employees}
            canApproveArtifacts={canApproveArtifacts}
          />
        )}
      </section>
    </>
  );
}

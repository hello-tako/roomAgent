import { Float, Line, Sparkles } from "@react-three/drei";
import { Canvas, useFrame } from "@react-three/fiber";
import { Bloom, ChromaticAberration, EffectComposer } from "@react-three/postprocessing";
import { BlendFunction } from "postprocessing";
import { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";

interface AgentOrbitConfig {
  name: string;
  color: string;
  radius: number;
  speed: number;
  tiltX: number;
  tiltZ: number;
  phase: number;
}

const AGENT_ORBITS: AgentOrbitConfig[] = [
  {
    name: "Claude Code",
    color: "#d97757",
    radius: 2.55,
    speed: 0.42,
    tiltX: 0.35,
    tiltZ: 0.18,
    phase: 0,
  },
  {
    name: "Codex",
    color: "#2de2c4",
    radius: 2.95,
    speed: 0.34,
    tiltX: -0.4,
    tiltZ: 0.25,
    phase: 1.7,
  },
  {
    name: "Gemini CLI",
    color: "#60a5fa",
    radius: 3.35,
    speed: 0.28,
    tiltX: 0.22,
    tiltZ: -0.45,
    phase: 3.2,
  },
  {
    name: "Cursor",
    color: "#a78bfa",
    radius: 2.2,
    speed: 0.5,
    tiltX: -0.25,
    tiltZ: -0.28,
    phase: 4.9,
  },
];

function computeOrbPosition(
  cfg: AgentOrbitConfig,
  t: number,
  target: THREE.Vector3,
): THREE.Vector3 {
  const angle = t * cfg.speed + cfg.phase;
  return target
    .set(Math.cos(angle) * cfg.radius, 0, Math.sin(angle) * cfg.radius)
    .applyEuler(new THREE.Euler(cfg.tiltX, 0, cfg.tiltZ));
}

function OrbitRing({ cfg }: { cfg: AgentOrbitConfig }) {
  const points = useMemo(() => {
    const pts: Array<[number, number, number]> = [];
    const segs = 72;
    const euler = new THREE.Euler(cfg.tiltX, 0, cfg.tiltZ);
    for (let i = 0; i <= segs; i += 1) {
      const a = (i / segs) * Math.PI * 2;
      const v = new THREE.Vector3(Math.cos(a) * cfg.radius, 0, Math.sin(a) * cfg.radius).applyEuler(
        euler,
      );
      pts.push([v.x, v.y, v.z]);
    }
    return pts;
  }, [cfg.radius, cfg.tiltX, cfg.tiltZ]);

  return <Line points={points} color={cfg.color} lineWidth={1} transparent opacity={0.22} />;
}

function AgentOrbNode({ cfg }: { cfg: AgentOrbitConfig }) {
  const groupRef = useRef<THREE.Group>(null);
  const pulseRef = useRef<THREE.Mesh>(null);
  const position = useMemo(() => new THREE.Vector3(), []);
  const beamGeometry = useMemo(() => {
    const geo = new THREE.BufferGeometry();
    const positions = new Float32Array(6);
    geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    return geo;
  }, []);

  const beamLine = useMemo(() => {
    const mat = new THREE.LineBasicMaterial({
      color: cfg.color,
      transparent: true,
      opacity: 0.45,
    });
    return new THREE.Line(beamGeometry, mat);
  }, [beamGeometry, cfg.color]);

  useEffect(() => {
    return () => {
      beamGeometry.dispose();
      beamLine.material.dispose();
    };
  }, [beamGeometry, beamLine]);

  useFrame(({ clock }) => {
    const t = clock.getElapsedTime();
    const pos = computeOrbPosition(cfg, t, position);
    if (groupRef.current) {
      groupRef.current.position.copy(pos);
    }
    if (pulseRef.current) {
      // Energy packet travelling along beam between orb and central room core
      const frac = (Math.sin(t * 1.8 + cfg.phase) + 1) * 0.5;
      pulseRef.current.position.set(pos.x * frac, pos.y * frac, pos.z * frac);
    }
    const attr = beamGeometry.getAttribute("position") as THREE.BufferAttribute;
    attr.setXYZ(0, 0, 0, 0);
    attr.setXYZ(1, pos.x, pos.y, pos.z);
    attr.needsUpdate = true;
  });

  return (
    <>
      <OrbitRing cfg={cfg} />
      <primitive object={beamLine} />
      <mesh ref={pulseRef}>
        <sphereGeometry args={[0.055, 12, 12]} />
        <meshBasicMaterial color={cfg.color} />
      </mesh>
      <group ref={groupRef}>
        <mesh>
          <sphereGeometry args={[0.17, 24, 24]} />
          <meshStandardMaterial
            color={cfg.color}
            emissive={cfg.color}
            emissiveIntensity={1.5}
            roughness={0.2}
            metalness={0.6}
          />
        </mesh>
        <mesh>
          <sphereGeometry args={[0.26, 20, 20]} />
          <meshBasicMaterial color={cfg.color} transparent opacity={0.16} />
        </mesh>
      </group>
    </>
  );
}

function RoomCoreScene({ scrollRatio }: { scrollRatio: React.MutableRefObject<number> }) {
  const rigRef = useRef<THREE.Group>(null);
  const coreOuterRef = useRef<THREE.Mesh>(null);
  const coreInnerRef = useRef<THREE.Mesh>(null);
  const pointerTarget = useMemo(() => new THREE.Vector2(0, 0), []);
  const pointerEnabled = useMemo(
    () => window.matchMedia("(hover: hover) and (pointer: fine)").matches,
    [],
  );

  useFrame((state, delta) => {
    const t = state.clock.getElapsedTime();
    if (pointerEnabled) pointerTarget.lerp(state.pointer, Math.min(1, delta * 3));

    if (coreOuterRef.current) {
      coreOuterRef.current.rotation.y = t * 0.22;
      coreOuterRef.current.rotation.x = Math.sin(t * 0.35) * 0.2;
    }
    if (coreInnerRef.current) {
      coreInnerRef.current.rotation.y = -t * 0.45;
      coreInnerRef.current.rotation.z = t * 0.3;
    }
    if (rigRef.current) {
      rigRef.current.rotation.y = THREE.MathUtils.lerp(
        rigRef.current.rotation.y,
        pointerTarget.x * 0.32,
        Math.min(1, delta * 4),
      );
      rigRef.current.rotation.x = THREE.MathUtils.lerp(
        rigRef.current.rotation.x,
        -pointerTarget.y * 0.2,
        Math.min(1, delta * 4),
      );
    }

    // Subtle scroll fly-in along Z axis
    const targetZ = 7.4 - scrollRatio.current * 2.1;
    state.camera.position.z = THREE.MathUtils.lerp(
      state.camera.position.z,
      targetZ,
      Math.min(1, delta * 4),
    );
    state.camera.position.y = THREE.MathUtils.lerp(
      state.camera.position.y,
      0.55 - scrollRatio.current * 0.35,
      Math.min(1, delta * 4),
    );
    state.camera.lookAt(0, 0, 0);
  });

  const aberrationOffset = useMemo(() => new THREE.Vector2(0.00055, 0.00055), []);

  return (
    <>
      <color attach="background" args={["#07080c"]} />
      <fog attach="fog" args={["#07080c", 8, 18]} />
      <ambientLight intensity={0.45} />
      <pointLight position={[5, 5, 5]} intensity={2.2} color="#2de2c4" />
      <pointLight position={[-5, -3, 4]} intensity={1.8} color="#8b7bff" />
      <pointLight position={[0, 4, -5]} intensity={1.2} color="#60a5fa" />

      <group ref={rigRef}>
        <Float speed={1.4} rotationIntensity={0.25} floatIntensity={0.35}>
          {/* Central Crystalline Room Core */}
          <mesh ref={coreOuterRef}>
            <icosahedronGeometry args={[1.08, 1]} />
            <meshPhysicalMaterial
              color="#121c2c"
              roughness={0.12}
              metalness={0.25}
              transmission={0.62}
              thickness={1.4}
              ior={1.38}
              clearcoat={1}
              clearcoatRoughness={0.12}
              emissive="#1a4e56"
              emissiveIntensity={0.45}
            />
          </mesh>

          {/* Wireframe Lattice Cage */}
          <mesh scale={1.14}>
            <icosahedronGeometry args={[1.08, 1]} />
            <meshBasicMaterial color="#2de2c4" wireframe transparent opacity={0.26} />
          </mesh>

          {/* Luminous Inner Core */}
          <mesh ref={coreInnerRef}>
            <octahedronGeometry args={[0.52, 0]} />
            <meshStandardMaterial
              color="#2de2c4"
              emissive="#2de2c4"
              emissiveIntensity={2.1}
              roughness={0.15}
              metalness={0.4}
            />
          </mesh>
        </Float>

        {AGENT_ORBITS.map((cfg) => (
          <AgentOrbNode key={cfg.name} cfg={cfg} />
        ))}
      </group>

      <Sparkles
        count={95}
        scale={[11, 7, 10]}
        size={1.6}
        speed={0.28}
        opacity={0.45}
        color="#2de2c4"
      />
      <Sparkles
        count={55}
        scale={[10, 6, 8]}
        size={1.3}
        speed={0.2}
        opacity={0.35}
        color="#8b7bff"
      />

      <EffectComposer multisampling={0}>
        <Bloom intensity={0.75} luminanceThreshold={0.45} mipmapBlur />
        <ChromaticAberration
          blendFunction={BlendFunction.NORMAL}
          offset={aberrationOffset}
          radialModulation={false}
          modulationOffset={0}
        />
      </EffectComposer>
    </>
  );
}

function StaticHeroPoster() {
  return (
    <div
      aria-hidden="true"
      className="relative flex h-full w-full items-center justify-center overflow-hidden bg-[#07080c]"
    >
      <div
        className="pointer-events-none absolute inset-0"
        style={{
          background:
            "radial-gradient(circle at 50% 45%, rgba(45,226,196,0.22), transparent 52%), radial-gradient(circle at 65% 35%, rgba(139,123,255,0.18), transparent 48%)",
        }}
      />
      <svg viewBox="0 0 600 420" className="h-auto w-[min(92%,640px)] opacity-90" fill="none">
        <ellipse
          cx="300"
          cy="210"
          rx="220"
          ry="86"
          stroke="#2de2c4"
          strokeOpacity="0.28"
          strokeWidth="1.2"
          transform="rotate(-14 300 210)"
        />
        <ellipse
          cx="300"
          cy="210"
          rx="185"
          ry="74"
          stroke="#8b7bff"
          strokeOpacity="0.28"
          strokeWidth="1.2"
          transform="rotate(18 300 210)"
        />
        <ellipse
          cx="300"
          cy="210"
          rx="250"
          ry="96"
          stroke="#60a5fa"
          strokeOpacity="0.2"
          strokeWidth="1.2"
          transform="rotate(6 300 210)"
        />
        <polygon
          points="300,126 368,166 368,254 300,294 232,254 232,166"
          fill="#0f1522"
          stroke="#2de2c4"
          strokeWidth="1.8"
        />
        <polygon
          points="300,162 338,210 300,258 262,210"
          fill="#2de2c4"
          fillOpacity="0.22"
          stroke="#8b7bff"
          strokeWidth="1.5"
        />
        <circle cx="115" cy="186" r="10" fill="#d97757" />
        <circle cx="485" cy="176" r="10" fill="#2de2c4" />
        <circle cx="442" cy="285" r="10" fill="#60a5fa" />
        <circle cx="164" cy="272" r="9" fill="#a78bfa" />
      </svg>
    </div>
  );
}

function detectWebGLSupport(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const canvas = document.createElement("canvas");
    return Boolean(canvas.getContext("webgl2") || canvas.getContext("webgl"));
  } catch {
    return false;
  }
}

export default function Hero3D() {
  const containerRef = useRef<HTMLDivElement>(null);
  const scrollRatioRef = useRef(0);
  const [inView, setInView] = useState(true);
  const [tabVisible, setTabVisible] = useState(true);
  const [reducedMotion, setReducedMotion] = useState(false);
  const [webglReady] = useState<boolean>(() => detectWebGLSupport());

  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReducedMotion(mq.matches);
    const onChange = (e: MediaQueryListEvent) => setReducedMotion(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    const onVis = () => setTabVisible(!document.hidden);
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const obs = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (entry) setInView(entry.isIntersecting);
      },
      { threshold: 0.05 },
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  useEffect(() => {
    const onScroll = () => {
      const vh = window.innerHeight || 800;
      scrollRatioRef.current = Math.min(1, Math.max(0, window.scrollY / vh));
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  if (!webglReady || reducedMotion) {
    return (
      <div ref={containerRef} className="h-full w-full">
        <StaticHeroPoster />
      </div>
    );
  }

  const active = inView && tabVisible;

  return (
    <div ref={containerRef} className="h-full w-full" aria-hidden="true">
      <Canvas
        dpr={[1, 1.5]}
        frameloop={active ? "always" : "never"}
        camera={{ position: [0, 0.55, 7.4], fov: 44 }}
        gl={{ antialias: true, powerPreference: "high-performance" }}
      >
        <RoomCoreScene scrollRatio={scrollRatioRef} />
      </Canvas>
    </div>
  );
}

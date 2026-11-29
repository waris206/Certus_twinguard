// Contract between the 3D Trust Scene and the pages that host it.

export type SceneNode = {
  id: string;
  kind: 'console' | 'network' | 'connector' | 'resource';
  label: string;
  sublabel?: string;
  /** Connectors only: false draws the gateway dark, with no packets through it. */
  enabled?: boolean;
  /** Where selecting this node goes. */
  href?: string;
};

export type SceneEdge = {
  from: string;
  to: string;
  /** Packets travel along live edges. */
  live: boolean;
};

/** Bump `at` to play the moment once: a device was revoked or challenged. */
export type ScenePulse = {
  kind: 'revoke' | 'challenge';
  at: number;
  /** Optional: the connector or resource it happened to; the shockwave starts at that gateway. Defaults to the first enabled gateway. */
  nodeId?: string;
};

export type TrustSceneProps = {
  /** live: drawn from `nodes` and `edges`. ambient: a decorative neighbourhood, for sign-in. */
  mode: 'live' | 'ambient';
  nodes?: SceneNode[];
  edges?: SceneEdge[];
  pulse?: ScenePulse | null;
  onNodeSelect?: (node: SceneNode) => void;
  /** Called once if WebGL cannot run, so the page can show its 2D diagram instead. */
  onUnavailable?: () => void;
  className?: string;
};

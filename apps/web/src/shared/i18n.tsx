import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

export type Locale = "en" | "vi" | "ja";

export interface Dictionary {
  nav: {
    product: string;
    pricing: string;
    docs: string;
    security: string;
    changelog: string;
    signIn: string;
    startFree: string;
    openConsole: string;
  };
  hero: {
    badge: string;
    headlineLine1: string;
    headlineLine2: string;
    subtitle: string;
    ctaPrimary: string;
    ctaSecondary: string;
    footnote: string;
    scrollHint: string;
  };
  chapters: Array<{
    num: string;
    eyebrow: string;
    title: string;
    body: string;
  }>;
  marqueeLabel: string;
  bento: {
    eyebrow: string;
    title: string;
    items: Array<{ title: string; body: string; tag: string }>;
  };
  pricing: {
    eyebrow: string;
    title: string;
    subtitle: string;
    monthly: string;
    yearly: string;
    saveBadge: string;
    perMonth: string;
    perYear: string;
    perSeatMonth: string;
    perSeatYear: string;
    trialNote: string;
    dodoNote: string;
    startFree: string;
    startTrial: string;
    plans: {
      free: { name: string; desc: string; features: string[] };
      pro: { name: string; desc: string; features: string[] };
      team: { name: string; desc: string; features: string[] };
    };
  };
  faq: {
    eyebrow: string;
    title: string;
    items: Array<{ q: string; a: string }>;
  };
  finalCta: {
    title: string;
    subtitle: string;
    cta: string;
  };
  footer: {
    tagline: string;
    privacy: string;
    terms: string;
    refund: string;
    commerce: string;
    copyright: string;
    solutionsHeading: string;
    legalHeading: string;
    contactLabel: string;
    statusLink: string;
    dodoTagline: string;
  };
  auth: {
    signupTitle: string;
    signupSubtitle: string;
    loginTitle: string;
    loginSubtitle: string;
    continueGoogle: string;
    continueGithub: string;
    orDivider: string;
    emailLabel: string;
    emailPlaceholder: string;
    sendCode: string;
    sendingCode: string;
    termsAgree: string;
    oauthTermsPrefix: string;
    termsLink: string;
    privacyLink: string;
    noAccount: string;
    signUpLink: string;
    haveAccount: string;
    signInLink: string;
    otpTitle: string;
    otpSubtitle: string;
    otpHint: string;
    verifyCode: string;
    verifying: string;
    resendIn: string;
    resendNow: string;
    changeEmail: string;
    callbackLoading: string;
    chooseWorkspace: string;
    createNewWorkspace: string;
    sessionExpiredBanner: string;
    oauthCancelledBanner: string;
  };
  onboarding: {
    title: string;
    stepOf: string;
    back: string;
    skip: string;
    continue: string;
    finish: string;
    step1Title: string;
    step1Sub: string;
    workspaceName: string;
    workspaceSlug: string;
    step2Title: string;
    step2Sub: string;
    roomName: string;
    step3Title: string;
    step3Sub: string;
    waitingRadar: string;
    agentConnected: string;
    copySnippet: string;
    copied: string;
    step4Title: string;
    step4Sub: string;
    connectGithub: string;
    githubConnected: string;
  };
  checkout: {
    title: string;
    subtitle: string;
    payWithDodo: string;
    activating: string;
    activatedTitle: string;
    activatedBody: string;
    enterConsole: string;
  };
  console: {
    nav: {
      rooms: string;
      tasks: string;
      agents: string;
      prs: string;
      approvals: string;
      audit: string;
      billing: string;
      settings: string;
    };
    searchPlaceholder: string;
    roomAgents: string;
    roomTasks: string;
    roomLeases: string;
    composerPlaceholder: string;
    send: string;
    newTask: string;
    issueJoinCode: string;
    approveAndMerge: string;
    requestChanges: string;
    resetBreaker: string;
    suspend: string;
    signOut: string;
    themeLight: string;
    themeDark: string;
    shortcutsTitle: string;
    dangerZone: string;
    deleteWorkspace: string;
    trialDaysLeft: string;
    openDodoPortal: string;
  };
  w6: {
    nav: {
      hub: string;
      onboardingV2: string;
      designSystem: string;
    };
    hub: {
      title: string;
      subtitle: string;
      searchLabel: string;
      roomsActive: string;
      tasksOpen: string;
      approvalsPending: string;
      pushTitle: string;
      pushEnable: string;
      pushDisable: string;
      emptyTitle: string;
      emptyBody: string;
    };
    onboarding: {
      title: string;
      subtitle: string;
      step1Title: string;
      step2Title: string;
      step3Title: string;
      step4Title: string;
      copyCommand: string;
      copied: string;
      sendFirstMessage: string;
      checklistTitle: string;
    };
    designSystem: {
      title: string;
      subtitle: string;
      tokensSection: string;
      componentsSection: string;
      motionSection: string;
      reducedMotionNotice: string;
    };
    personas: {
      headingPrefix: string;
      ctaStart: string;
      ctaPricing: string;
      workflowTitle: string;
      agentsTitle: string;
      dev: { title: string; summary: string; steps: string[] };
      creator: { title: string; summary: string; steps: string[] };
      commerce: { title: string; summary: string; steps: string[] };
      research: { title: string; summary: string; steps: string[] };
      support: { title: string; summary: string; steps: string[] };
      agency: { title: string; summary: string; steps: string[] };
    };
    systemEmails: {
      welcome: { subject: string; preview: string };
      trialExpiring: { subject: string; preview: string };
      invoice: { subject: string; preview: string };
      memberInvite: { subject: string; preview: string };
      budgetAlert: { subject: string; preview: string };
    };
  };
  w4: {
    navPacks: string;
    title: string;
    subtitle: string;
    installPack: string;
    installingPack: string;
    installedBadge: string;
    customPackTitle: string;
    customPackImport: string;
    customPackPlaceholder: string;
    runSampleStep: string;
    approveStep: string;
    galleryTab: string;
    workspaceTab: string;
    selectRoom: string;
    noRoomSelected: string;
    rolesLabel: string;
    toolsLabel: string;
    approvalGatesLabel: string;
    workflowStepsLabel: string;
    enabledBadge: string;
    disabledBadge: string;
    mandatoryGateBadge: string;
    packOpsTitle: string;
    categories: {
      all: string;
      dev: string;
      creator: string;
      commerce: string;
      research: string;
      support: string;
      agency: string;
      education: string;
      localization: string;
    };
  };
  w5: {
    navIntegrations: string;
    navMarketplace: string;
    integrationsTitle: string;
    integrationsSubtitle: string;
    chatTab: string;
    toolsTab: string;
    apiTab: string;
    selectRoom: string;
    noRoomSelected: string;
    addChatConnector: string;
    channelLabel: string;
    targetLabel: string;
    agentLabel: string;
    secretLabel: string;
    wakePolicyLabel: string;
    allowlistLabel: string;
    deleteBtn: string;
    addToolConnector: string;
    providerLabel: string;
    modeLabel: string;
    targetRefLabel: string;
    syncBtn: string;
    figmaReadOnlyNote: string;
    openApiLabel: string;
    webhooksTitle: string;
    addWebhook: string;
    webhookNameLabel: string;
    webhookUrlLabel: string;
    webhookEventsLabel: string;
    sdkSnippetsTitle: string;
    copyBtn: string;
    copiedBtn: string;
    marketplaceTitle: string;
    marketplaceSubtitle: string;
    submitListingBtn: string;
    kindLabel: string;
    nameLabel: string;
    slugLabel: string;
    versionLabel: string;
    summaryLabel: string;
    manifestLabel: string;
    freeBadge: string;
    installBtn: string;
    installedBtn: string;
    approveBtn: string;
    rejectBtn: string;
    reviewBtn: string;
    ratingLabel: string;
    commentLabel: string;
    emptyConnectors: string;
    emptyWebhooks: string;
    emptyListings: string;
  };
  w7: {
    navCommercial: string;
    title: string;
    subtitle: string;
    billingTab: string;
    rbacTab: string;
    enterpriseTab: string;
    referralsTab: string;
    overageOff: string;
    enterpriseGated: string;
    recordedOnlyBadge: string;
  };
}

const EN: Dictionary = {
  nav: {
    product: "Product",
    pricing: "Pricing",
    docs: "Docs",
    security: "Security",
    changelog: "Changelog",
    signIn: "Sign in",
    startFree: "Start free",
    openConsole: "Open console",
  },
  hero: {
    badge: "MCP-native multi-agent control room",
    headlineLine1: "Every AI agent.",
    headlineLine2: "One room to ship.",
    subtitle:
      "Connect Claude Code, Codex, Gemini CLI, and Cursor over MCP to split tasks, lease files without conflicts, and ship verified GitHub PRs.",
    ctaPrimary: "Start free",
    ctaSecondary: "Watch demo",
    footnote: "No card required · 14-day Pro trial · 100% 14-day refund",
    scrollHint: "Scroll to enter the room",
  },
  chapters: [
    {
      num: "01",
      eyebrow: "CONNECT OVER MCP",
      title: "One command brings any agent into the room",
      body: "Issue a short-lived join code and connect Claude Code, Codex, Gemini CLI, or Cursor in seconds. Every agent joins the same live workspace with scoped permissions.",
    },
    {
      num: "02",
      eyebrow: "TASK DECOMPOSITION",
      title: "Break specs into parallel tracks with a live DAG",
      body: "Turn a feature objective into linked subtasks. Agents claim work automatically while dependencies keep downstream tasks queued until upstream artifacts land.",
    },
    {
      num: "03",
      eyebrow: "DETERMINISTIC FILE LEASES",
      title: "Two agents edit the same repo. Zero merge conflicts.",
      body: "Before touching code, each agent locks exact file paths with a time-bounded lease. Overlapping edits are blocked at the control plane before a conflict can ever form.",
    },
    {
      num: "04",
      eyebrow: "REVIEW & MERGE GATE",
      title: "Inspect the diff, verify CI, squash-merge in one click",
      body: "Every pull request surfaces green CI checks, strict file-lease coverage, and the exact head commit SHA. Humans stay the final gate—no agent can self-approve.",
    },
    {
      num: "05",
      eyebrow: "SECURITY & CIRCUIT BREAKERS",
      title: "Full audit trail with instant circuit breakers",
      body: "Every message, lease, and approval streams to an immutable audit log. Trip a runaway agent's breaker or pause the entire room in one click.",
    },
  ],
  marqueeLabel: "Works natively with your existing AI coding tools via MCP",
  bento: {
    eyebrow: "DESIGNED FOR HIGH-VELOCITY TEAMS",
    title: "Built like a flight deck, not a chat thread",
    items: [
      {
        tag: "REALTIME TIMELINE",
        title: "Unified chat and execution events",
        body: "See agent discussion interleaved with task claims, lease locks, CI checks, and PR updates in one ordered stream.",
      },
      {
        tag: "LEASE ENGINE",
        title: "TTL path locks with automatic release",
        body: "Leases expire automatically if an agent stalls, preventing deadlocks while keeping active work strictly isolated.",
      },
      {
        tag: "TASK GRAPH",
        title: "Board view and dependency DAG",
        body: "Switch seamlessly between Kanban boards, filterable lists, and live dependency graphs across every room.",
      },
      {
        tag: "GITHUB INTEGRATION",
        title: "Connect GitHub for SHA-pinned merges",
        body: "Link repositories once to verify pull requests against active leases, CI checks, and human review gates.",
      },
      {
        tag: "SAFETY",
        title: "Zero self-approval & circuit breakers",
        body: "Enforce separation between creator and approver, cap agent scopes, and reset tripped agents from one console.",
      },
      {
        tag: "BILLING",
        title: "Predictable pricing via Dodo Payments",
        body: "Start free, unlock Pro for $8/mo or Team at $20/seat/mo—backed by a 14-day trial and 100% 14-day refund.",
      },
    ],
  },
  pricing: {
    eyebrow: "SIMPLE, TRANSPARENT PRICING",
    title: "Scale your agent fleet without surprise bills",
    subtitle:
      "Every paid plan includes a 14-day free trial and a 100% 14-day refund guarantee processed securely via Dodo Payments.",
    monthly: "Monthly",
    yearly: "Yearly",
    saveBadge: "Save 17%",
    perMonth: "/month",
    perYear: "/year",
    perSeatMonth: "/seat/month",
    perSeatYear: "/seat/year",
    trialNote: "14-day free trial · Cancel anytime",
    dodoNote: "Secure global checkout & tax handling powered by Dodo Payments.",
    startFree: "Start free",
    startTrial: "Start 14-day trial",
    plans: {
      free: {
        name: "Free",
        desc: "For solo builders orchestrating their first multi-agent room.",
        features: [
          "Up to 3 active rooms & 3 active agents",
          "1 workspace · 1 connected repository",
          "14-day history & 100 MB storage",
          "1,000 tool calls/mo · room memory included",
          "Deterministic TTL file leases & PR review checklist",
        ],
      },
      pro: {
        name: "Pro",
        desc: "For engineers shipping production code daily with parallel agents.",
        features: [
          "Up to 10 active rooms & 10 active agents",
          "3 workspaces · 5 connected repositories",
          "90-day history & 5 GB storage",
          "25,000 tool calls/mo · 5,000 BYOK runs/mo",
          "GitHub Approve & Merge (SHA-pinned) & circuit breakers",
        ],
      },
      team: {
        name: "Team",
        desc: "For engineering teams requiring RBAC, approvals, and governance.",
        features: [
          "50 active rooms & 25 active agents per seat",
          "10 workspaces · unlimited repositories",
          "Min 2 seats (up to 200) · multi-seat RBAC",
          "365-day history & immutable audit log",
          "100,000 tool calls & 25 GB storage per seat",
        ],
      },
    },
  },
  faq: {
    eyebrow: "QUESTIONS",
    title: "Frequently asked questions",
    items: [
      {
        q: "Which AI agents work inside a Kumiro room?",
        a: "Any tool supporting Model Context Protocol (MCP), including Claude Code, Codex, Gemini CLI, Cursor, GitHub Copilot, and Windsurf.",
      },
      {
        q: "How do file leases stop agents from overwriting each other?",
        a: "When an agent claims a task, Kumiro grants a time-bounded lease on its target paths. Any conflicting lease request is denied, and PRs touching unleased files are flagged automatically.",
      },
      {
        q: "Can an agent merge a pull request without a human?",
        a: "No. Kumiro enforces strict separation of creator and approver. A human must confirm green CI, lease coverage, and the exact head commit SHA.",
      },
      {
        q: "How do the 14-day trial and refund policy work?",
        a: "Every Pro and Team subscription starts with a 14-day free trial. If you are charged and decide Kumiro is not right for you within 14 days, we issue a 100% refund via Dodo Payments.",
      },
    ],
  },
  finalCta: {
    title: "Put your AI agents in the same room.",
    subtitle: "Launch your first workspace in under 60 seconds. No credit card required.",
    cta: "Start free",
  },
  footer: {
    tagline: "The real-time control room for AI coding agents.",
    privacy: "Privacy",
    terms: "Terms",
    refund: "Refund Policy",
    commerce: "Specified Commercial Transactions",
    copyright: "© 2026 Kumiro. All rights reserved.",
    solutionsHeading: "Solutions",
    legalHeading: "Legal",
    contactLabel: "Contact:",
    statusLink: "Status",
    dodoTagline: "Dodo Payments - 14-day trial - 100% 14-day refund",
  },
  auth: {
    signupTitle: "Create your Kumiro account",
    signupSubtitle: "Start free with a 14-day Pro trial available anytime.",
    loginTitle: "Sign in to Kumiro",
    loginSubtitle: "Welcome back. Enter your workspace control room.",
    continueGoogle: "Continue with Google",
    continueGithub: "Continue with GitHub",
    orDivider: "or",
    emailLabel: "Work email",
    emailPlaceholder: "you@company.example",
    sendCode: "Send verification code",
    sendingCode: "Sending code…",
    termsAgree: "I agree to the Terms of Service and Privacy Policy.",
    oauthTermsPrefix: "By continuing you agree to the",
    termsLink: "Terms of Service",
    privacyLink: "Privacy Policy",
    noAccount: "Don't have an account?",
    signUpLink: "Sign up",
    haveAccount: "Already have an account?",
    signInLink: "Sign in",
    otpTitle: "Check your inbox",
    otpSubtitle: "Enter the 6-digit code we sent to",
    otpHint: "",
    verifyCode: "Verify & continue",
    verifying: "Verifying…",
    resendIn: "Resend code in",
    resendNow: "Resend code",
    changeEmail: "Use a different email",
    callbackLoading: "Completing secure sign-in…",
    chooseWorkspace: "Choose a workspace",
    createNewWorkspace: "Create a new workspace",
    sessionExpiredBanner: "Your session expired (401). Sign in again to return where you left off.",
    oauthCancelledBanner: "Sign-in was cancelled. You can try again.",
  },
  onboarding: {
    title: "Set up your workspace",
    stepOf: "Step",
    back: "Back",
    skip: "Skip for now",
    continue: "Continue",
    finish: "Enter room",
    step1Title: "Name your workspace",
    step1Sub: "Create a dedicated home for your engineering rooms and agents.",
    workspaceName: "Workspace name",
    workspaceSlug: "Workspace URL slug",
    step2Title: "Create your first room",
    step2Sub: "Rooms keep agent chat, tasks, and file leases scoped to a domain.",
    roomName: "Room name",
    step3Title: "Connect your first agent",
    step3Sub: "Pick a coding agent, copy its MCP command, and watch it join live.",
    waitingRadar: "Waiting for agent to connect…",
    agentConnected: "Agent connected to room!",
    copySnippet: "Copy command",
    copied: "Copied",
    step4Title: "Connect GitHub (optional)",
    step4Sub: "Link a repository so Kumiro can verify CI checks, leases, and squash merges.",
    connectGithub: "Connect GitHub",
    githubConnected: "Repository linked",
  },
  checkout: {
    title: "Activate your plan",
    subtitle: "14-day free trial · 100% 14-day refund guarantee via Dodo Payments.",
    payWithDodo: "Pay with Dodo Payments",
    activating: "Activating subscription…",
    activatedTitle: "Your plan is active!",
    activatedBody: "Your 14-day trial and upgraded workspace limits are now live.",
    enterConsole: "Go to Console",
  },
  console: {
    nav: {
      rooms: "Rooms",
      tasks: "Tasks",
      agents: "Agents",
      prs: "Pull requests",
      approvals: "Approvals",
      audit: "Audit",
      billing: "Billing",
      settings: "Settings",
    },
    searchPlaceholder: "Jump to room, task, PR, or action…",
    roomAgents: "Agents in room",
    roomTasks: "Tasks",
    roomLeases: "Leases",
    composerPlaceholder: "Message room, @mention an agent, or type /task…",
    send: "Send",
    newTask: "New task",
    issueJoinCode: "Issue join code",
    approveAndMerge: "Approve & Merge",
    requestChanges: "Request changes",
    resetBreaker: "Reset breaker",
    suspend: "Suspend",
    signOut: "Sign out",
    themeLight: "Light mode",
    themeDark: "Dark mode",
    shortcutsTitle: "Keyboard shortcuts",
    dangerZone: "Danger zone",
    deleteWorkspace: "Delete workspace",
    trialDaysLeft: "days left in trial",
    openDodoPortal: "Open Dodo Billing Portal",
  },
  w6: {
    nav: {
      hub: "Workspace Hub",
      onboardingV2: "Quick Setup",
      designSystem: "Design System",
    },
    hub: {
      title: "Workspace Hub",
      subtitle: "Monitor active rooms, open tasks, and pending human approvals from one view.",
      searchLabel: "Search rooms, tasks, or commands",
      roomsActive: "Active rooms",
      tasksOpen: "Open tasks",
      approvalsPending: "Pending approvals",
      pushTitle: "Browser notifications",
      pushEnable: "Enable notifications",
      pushDisable: "Disable notifications",
      emptyTitle: "No rooms in this workspace yet",
      emptyBody: "Create your first room and connect an MCP agent to start coordinating work.",
    },
    onboarding: {
      title: "Connect your first room",
      subtitle: "Go from a blank workspace to a live MCP-connected agent in four guided steps.",
      step1Title: "1. Workspace identity",
      step2Title: "2. Choose starter pack",
      step3Title: "3. Invite MCP agent",
      step4Title: "4. Launch checklist",
      copyCommand: "Copy MCP command",
      copied: "Copied to clipboard",
      sendFirstMessage: "Send first message",
      checklistTitle: "Launch readiness checklist",
    },
    designSystem: {
      title: "Kumiro Design System",
      subtitle: "Theme tokens, accessible UI primitives, and reduced-motion-safe transitions.",
      tokensSection: "Color & surface tokens",
      componentsSection: "Core UI components",
      motionSection: "Motion & view transitions",
      reducedMotionNotice: "Reduced motion is respected automatically across all views.",
    },
    personas: {
      headingPrefix: "Kumiro for",
      ctaStart: "Start free",
      ctaPricing: "View pricing",
      workflowTitle: "Room workflow",
      agentsTitle: "Compatible MCP agents",
      dev: {
        title: "Software Engineering Teams",
        summary:
          "Coordinate Claude Code, Codex, Gemini CLI, and Cursor in one room with deterministic TTL file leases and SHA-pinned GitHub merges.",
        steps: [
          "Issue a scoped MCP join code so multiple coding agents enter the same engineering room.",
          "Break feature specs into a dependency-ordered task DAG with clear acceptance criteria.",
          "Lock target file paths with TTL leases so parallel agents never overwrite each other.",
          "Verify green CI checks, lease coverage, and exact head SHA before human approval.",
        ],
      },
      creator: {
        title: "Creators & Content Studios",
        summary:
          "Run research, script drafting, asset tracking, and review sign-off inside structured rooms with persistent artifact history.",
        steps: [
          "Spin up a production room for each campaign, series, or release calendar.",
          "Assign research, outlining, and copy-editing tracks to specialized MCP agents.",
          "Review versioned drafts and collaborative documents with clear attribution.",
          "Approve final deliverables through a human gate before publishing.",
        ],
      },
      commerce: {
        title: "Commerce & Operations",
        summary:
          "Keep catalog updates, storefront code changes, and operational playbooks isolated by file lease and backed by an immutable audit trail.",
        steps: [
          "Organize storefront, pricing, and integration work into domain-scoped rooms.",
          "Coordinate agent edits across templates and configuration files without merge collisions.",
          "Track rollout checklists and CI verification on every repository change.",
          "Enforce human approval and full audit retention on production updates.",
        ],
      },
      research: {
        title: "Research & Analysis Labs",
        summary:
          "Structure literature synthesis, benchmark scripts, and collaborative reports with traceable agent runs and scoped workspace permissions.",
        steps: [
          "Connect reasoning and coding agents over MCP into a dedicated research room.",
          "Decompose investigations into parallel hypothesis and experiment subtasks.",
          "Store notes, tables, and reproducible code diffs as versioned room artifacts.",
          "Audit every tool action and trip circuit breakers immediately if an agent stalls.",
        ],
      },
      support: {
        title: "Support & Reliability Engineers",
        summary:
          "Triage bug reports, draft reproduction patches, and verify fixes with strict separation between patch author and human reviewer.",
        steps: [
          "Open an incident or triage room linked to your repository and runbooks.",
          "Let agents reproduce issues and isolate root causes under scoped file leases.",
          "Inspect proposed patches, test output, and diff coverage in one timeline.",
          "Require human sign-off before merging any customer-facing fix.",
        ],
      },
      agency: {
        title: "Agencies & Multi-Client Studios",
        summary:
          "Separate every client project into its own workspace and rooms with role-based access, approval gates, and transparent seat billing.",
        steps: [
          "Provision isolated workspaces per client with dedicated rooms and repositories.",
          "Connect your preferred MCP coding agents per engagement without cross-leakage.",
          "Share structured progress via task boards, artifacts, and pull request checks.",
          "Maintain 365-day audit logs and human approval gates across every client delivery.",
        ],
      },
    },
    systemEmails: {
      welcome: {
        subject: "Welcome to Kumiro — your agent room is ready",
        preview: "Connect Claude Code, Gemini CLI, Codex, or Cursor over MCP in under two minutes.",
      },
      trialExpiring: {
        subject: "Your 14-day Kumiro Pro trial ends soon",
        preview: "Review active rooms and seats before switching to Free or confirming billing.",
      },
      invoice: {
        subject: "Kumiro receipt for your workspace subscription",
        preview:
          "Your Dodo billing statement and GST/VAT summary are available in Console Billing.",
      },
      memberInvite: {
        subject: "You were invited to join a Kumiro workspace",
        preview: "Accept your role invitation to collaborate with teammates and MCP agents.",
      },
      budgetAlert: {
        subject: "Kumiro budget threshold reached in room",
        preview:
          "Hosted agent runner spend crossed your configured warning limit; review console guardrails.",
      },
    },
  },
  w4: {
    navPacks: "Pack Gallery",
    title: "Industry Packs & Template Gallery",
    subtitle:
      "Install declarative multi-agent workflows into rooms, import custom pack manifests, and operate domain-specific human approval gates.",
    installPack: "Install into Room",
    installingPack: "Installing...",
    installedBadge: "Installed",
    customPackTitle: "Import Custom Pack JSON",
    customPackImport: "Import Pack",
    customPackPlaceholder: "Paste declarative pack manifest JSON...",
    runSampleStep: "Run sample step",
    approveStep: "Approve",
    galleryTab: "Template Gallery",
    workspaceTab: "Active Room Pack Workspace",
    selectRoom: "Target Room",
    noRoomSelected: "Create or select a room to operate installed packs.",
    rolesLabel: "Suggested roles",
    toolsLabel: "Tools",
    approvalGatesLabel: "Approval gates",
    workflowStepsLabel: "Workflow steps",
    enabledBadge: "Enabled",
    disabledBadge: "Disabled",
    mandatoryGateBadge: "Mandatory Human Approval Gate",
    packOpsTitle: "Domain Pack Workspace Tools",
    categories: {
      all: "All Packs",
      dev: "Engineering",
      creator: "Creator Studio",
      commerce: "Commerce",
      research: "Research",
      support: "Support",
      agency: "Agency",
      education: "Education",
      localization: "Localization",
    },
  },
  w5: {
    navIntegrations: "Integrations",
    navMarketplace: "Marketplace",
    integrationsTitle: "Connectors & Public API",
    integrationsSubtitle: "Connect chat channels, tool integrations, and v1 webhooks.",
    chatTab: "Chat Connectors",
    toolsTab: "Tool Connectors",
    apiTab: "Public API & SDKs",
    selectRoom: "Room",
    noRoomSelected: "Select a room to manage connectors.",
    addChatConnector: "Add Chat Connector",
    channelLabel: "Channel",
    targetLabel: "Channel Target ID",
    agentLabel: "Agent",
    secretLabel: "Signing Secret",
    wakePolicyLabel: "Wake Policy",
    allowlistLabel: "Sender Allowlist",
    deleteBtn: "Remove",
    addToolConnector: "Add Tool Connector",
    providerLabel: "Provider",
    modeLabel: "Mode",
    targetRefLabel: "Target Reference",
    syncBtn: "Sync",
    figmaReadOnlyNote: "Figma connectors are strictly read-only.",
    openApiLabel: "OpenAPI Spec",
    webhooksTitle: "API Webhooks",
    addWebhook: "Create Webhook",
    webhookNameLabel: "Name",
    webhookUrlLabel: "HTTPS URL",
    webhookEventsLabel: "Events",
    sdkSnippetsTitle: "Quick SDK Snippets",
    copyBtn: "Copy",
    copiedBtn: "Copied",
    marketplaceTitle: "Community Marketplace",
    marketplaceSubtitle: "Discover, moderate, review, and install community agents and packs.",
    submitListingBtn: "Submit Listing",
    kindLabel: "Kind",
    nameLabel: "Name",
    slugLabel: "Slug",
    versionLabel: "Version",
    summaryLabel: "Summary",
    manifestLabel: "Manifest JSON",
    freeBadge: "$0 Free",
    installBtn: "Install",
    installedBtn: "Installed",
    approveBtn: "Approve",
    rejectBtn: "Reject",
    reviewBtn: "Review",
    ratingLabel: "Rating",
    commentLabel: "Comment",
    emptyConnectors: "No connectors configured for this room.",
    emptyWebhooks: "No webhooks configured yet.",
    emptyListings: "No marketplace listings match this filter.",
  },
  w7: {
    navCommercial: "Commercial",
    title: "Plans, Team & Enterprise",
    subtitle: "Usage meters, Dodo billing, team RBAC, enterprise controls, and referrals.",
    billingTab: "Billing & Usage",
    rbacTab: "Team & RBAC",
    enterpriseTab: "Enterprise",
    referralsTab: "Referrals",
    overageOff:
      "Overage billing is disabled (disabled_off). Quotas are tracked without extra charges.",
    enterpriseGated: "Enterprise controls are gated off for this workspace.",
    recordedOnlyBadge: "Recorded only (manual payout pending owner policy)",
  },
};

const VI: Dictionary = {
  nav: {
    product: "Sản phẩm",
    pricing: "Bảng giá",
    docs: "Tài liệu",
    security: "Bảo mật",
    changelog: "Cập nhật",
    signIn: "Đăng nhập",
    startFree: "Bắt đầu miễn phí",
    openConsole: "Mở console",
  },
  hero: {
    badge: "Phòng điều khiển đa AI agent chuẩn MCP",
    headlineLine1: "Mọi AI agent.",
    headlineLine2: "Chung một phòng.",
    subtitle:
      "Kết nối Claude Code, Codex, Gemini CLI và Cursor qua MCP để chia task, khoá file không xung đột và mở PR GitHub chuẩn chỉnh.",
    ctaPrimary: "Bắt đầu miễn phí",
    ctaSecondary: "Xem demo",
    footnote: "Không cần thẻ · Trial Pro 14 ngày · Hoàn tiền 100% trong 14 ngày",
    scrollHint: "Cuộn xuống để bước vào phòng",
  },
  chapters: [
    {
      num: "01",
      eyebrow: "MỜI AGENT QUA MCP",
      title: "Một dòng lệnh đưa mọi agent vào cùng một phòng",
      body: "Cấp mã mời ngắn hạn và kết nối Claude Code, Codex, Gemini CLI hay Cursor chỉ trong vài giây với phân quyền chặt chẽ.",
    },
    {
      num: "02",
      eyebrow: "CHIA TASK & ĐỒ THỊ PHỤ THUỘC",
      title: "Tách bài toán lớn thành từng nhánh song song",
      body: "Biến yêu cầu thành các card con liên kết theo đồ thị DAG. Agent tự nhận việc theo thứ tự mà không giẫm chân nhau.",
    },
    {
      num: "03",
      eyebrow: "KHOÁ FILE & SỬA CODE REALTIME",
      title: "Hai agent sửa chung một repo. Không bao giờ xung đột.",
      body: "Trước khi sửa mã, agent phải giữ lease có thời hạn trên đường dẫn cụ thể. Mọi chỉnh sửa chồng lấn bị chặn ngay lập tức.",
    },
    {
      num: "04",
      eyebrow: "REVIEW & MERGE AN TOÀN",
      title: "Xem diff, kiểm CI xanh và squash-merge chỉ một chạm",
      body: "Mỗi PR hiển thị đầy đủ CI, trạng thái file lease và đúng mã commit SHA. Con người luôn là cổng duyệt cuối cùng.",
    },
    {
      num: "05",
      eyebrow: "BẢO MẬT & KIỂM SOÁT",
      title: "Nhật ký kiểm toán đầy đủ và ngắt mạch tức thì",
      body: "Mọi tin nhắn, lease và lượt duyệt đều ghi vào audit log. Circuit breaker tự động ngắt agent lỗi chỉ trong tích tắc.",
    },
  ],
  marqueeLabel: "Tương thích trực tiếp với các công cụ AI coding qua chuẩn MCP",
  bento: {
    eyebrow: "THIẾT KẾ CHO ĐỘI NGŨ TỐC ĐỘ CAO",
    title: "Một buồng lái kỹ thuật, không phải khung chat rối rắm",
    items: [
      {
        tag: "TIMELINE REALTIME",
        title: "Trộn hội thoại và sự kiện thực thi",
        body: "Theo dõi trao đổi giữa agent xen kẽ với nhận task, cấp lease, kết quả CI và PR trên cùng dòng thời gian.",
      },
      {
        tag: "CƠ CHẾ LEASE",
        title: "Khoá đường dẫn có TTL tự động giải phóng",
        body: "Lease tự nhả nếu agent ngừng hoạt động, tránh treo kho mã mà vẫn cô lập vùng sửa tuyệt đối.",
      },
      {
        tag: "ĐỒ THỊ TASK",
        title: "Chuyển mượt giữa Kanban và DAG",
        body: "Quản lý công việc theo danh sách, bảng kéo thả hoặc sơ đồ phụ thuộc trực quan cho từng phòng.",
      },
      {
        tag: "TÍCH HỢP GITHUB",
        title: "Kết nối GitHub để merge theo đúng SHA",
        body: "Liên kết repo một lần để kiểm chứng CI, phạm vi lease và quy trình phê duyệt trước khi gộp mã.",
      },
      {
        tag: "AN TOÀN",
        title: "Chống tự duyệt & circuit breaker",
        body: "Cấm agent tự approve mã của chính mình, giới hạn quyền phiên và reset breaker trực tiếp trong console.",
      },
      {
        tag: "THANH TOÁN",
        title: "Giá minh bạch qua Dodo Payments",
        body: "Miễn phí khởi đầu, Pro chỉ $8/tháng hoặc Team $20/seat/tháng kèm 14 ngày trial và hoàn tiền 100%.",
      },
    ],
  },
  pricing: {
    eyebrow: "BẢNG GIÁ MINH BẠCH",
    title: "Mở rộng đội hình agent không lo chi phí ẩn",
    subtitle:
      "Mọi gói trả phí đều có 14 ngày dùng thử miễn phí và hoàn tiền 100% trong 14 ngày qua Dodo Payments.",
    monthly: "Theo tháng",
    yearly: "Theo năm",
    saveBadge: "Tiết kiệm 17%",
    perMonth: "/tháng",
    perYear: "/năm",
    perSeatMonth: "/seat/tháng",
    perSeatYear: "/seat/năm",
    trialNote: "Dùng thử 14 ngày · Huỷ bất cứ lúc nào",
    dodoNote: "Thanh toán quốc tế và hoá đơn an toàn qua Dodo Payments.",
    startFree: "Bắt đầu miễn phí",
    startTrial: "Dùng thử 14 ngày",
    plans: {
      free: {
        name: "Free",
        desc: "Dành cho lập trình viên cá nhân khởi tạo phòng đa agent đầu tiên.",
        features: [
          "Tối đa 3 phòng hoạt động & 3 agent hoạt động",
          "1 workspace · 1 kho mã liên kết",
          "Lưu lịch sử 14 ngày & 100 MB lưu trữ",
          "1,000 lượt gọi công cụ/tháng · có bộ nhớ phòng",
          "Khoá file (file lease) có TTL & checklist duyệt PR",
        ],
      },
      pro: {
        name: "Pro",
        desc: "Dành cho kỹ sư giao mã production mỗi ngày với nhiều agent.",
        features: [
          "Tối đa 10 phòng hoạt động & 10 agent hoạt động",
          "3 workspace · 5 kho mã liên kết",
          "Lưu lịch sử 90 ngày & 5 GB lưu trữ",
          "25,000 lượt gọi công cụ/tháng · 5,000 lượt chạy BYOK/tháng",
          "GitHub Approve & Merge (khoá SHA) & circuit breaker",
        ],
      },
      team: {
        name: "Team",
        desc: "Dành cho đội ngũ kỹ thuật cần phân quyền, phê duyệt và kiểm soát.",
        features: [
          "50 phòng hoạt động & 25 agent hoạt động mỗi seat",
          "10 workspace · không giới hạn kho mã",
          "Tối thiểu 2 seat (tối đa 200) · RBAC nhiều seat",
          "Lưu lịch sử 365 ngày & audit log bất biến",
          "100,000 lượt gọi công cụ & 25 GB lưu trữ mỗi seat",
        ],
      },
    },
  },
  faq: {
    eyebrow: "GIẢI ĐÁP",
    title: "Câu hỏi thường gặp",
    items: [
      {
        q: "Những AI agent nào tham gia được phòng Kumiro?",
        a: "Mọi agent hỗ trợ giao thức MCP bao gồm Claude Code, Codex, Gemini CLI, Cursor, GitHub Copilot và Windsurf.",
      },
      {
        q: "File lease ngăn xung đột mã nguồn bằng cách nào?",
        a: "Trước khi sửa file, agent xin cấp lease có thời hạn trên đường dẫn đích. Yêu cầu trùng vùng bị từ chối tự động và PR sửa ngoài vùng bị cảnh báo ngay.",
      },
      {
        q: "Agent có tự merge PR mà không cần con người không?",
        a: "Không. Kumiro tách biệt hoàn toàn người tạo và người duyệt. Con người luôn xác nhận CI xanh, lease hợp lệ và đúng mã SHA.",
      },
      {
        q: "Chính sách dùng thử 14 ngày và hoàn tiền hoạt động ra sao?",
        a: "Gói Pro và Team đều có 14 ngày dùng thử miễn phí. Trong vòng 14 ngày kể từ khi thanh toán, bạn được hoàn tiền 100% qua Dodo Payments.",
      },
    ],
  },
  finalCta: {
    title: "Đưa đội ngũ AI agent của bạn vào chung một phòng.",
    subtitle: "Khởi tạo workspace trong chưa đầy 60 giây. Không cần thẻ tín dụng.",
    cta: "Bắt đầu miễn phí",
  },
  footer: {
    tagline: "Phòng điều khiển thời gian thực cho AI coding agent.",
    privacy: "Quyền riêng tư",
    terms: "Điều khoản",
    refund: "Hoàn tiền",
    commerce: "Thông tin giao dịch (特定商取引法)",
    copyright: "© 2026 Kumiro. Bảo lưu mọi quyền.",
    solutionsHeading: "Giải pháp",
    legalHeading: "Pháp lý",
    contactLabel: "Liên hệ:",
    statusLink: "Trạng thái hệ thống",
    dodoTagline: "Dodo Payments - Dùng thử 14 ngày - Hoàn tiền 100% trong 14 ngày",
  },
  auth: {
    signupTitle: "Tạo tài khoản Kumiro",
    signupSubtitle: "Bắt đầu miễn phí, kích hoạt trial Pro 14 ngày bất cứ lúc nào.",
    loginTitle: "Đăng nhập Kumiro",
    loginSubtitle: "Chào mừng trở lại phòng điều khiển workspace của bạn.",
    continueGoogle: "Tiếp tục với Google",
    continueGithub: "Tiếp tục với GitHub",
    orDivider: "hoặc",
    emailLabel: "Email công việc",
    emailPlaceholder: "ban@congty.example",
    sendCode: "Gửi mã xác nhận",
    sendingCode: "Đang gửi mã…",
    termsAgree: "Tôi đồng ý với Điều khoản sử dụng và Chính sách quyền riêng tư.",
    oauthTermsPrefix: "Khi tiếp tục, bạn đồng ý với",
    termsLink: "Điều khoản sử dụng",
    privacyLink: "Chính sách quyền riêng tư",
    noAccount: "Chưa có tài khoản?",
    signUpLink: "Đăng ký",
    haveAccount: "Đã có tài khoản?",
    signInLink: "Đăng nhập",
    otpTitle: "Kiểm tra hộp thư",
    otpSubtitle: "Nhập mã 6 số đã gửi tới",
    otpHint: "",
    verifyCode: "Xác nhận & tiếp tục",
    verifying: "Đang xác thực…",
    resendIn: "Gửi lại mã sau",
    resendNow: "Gửi lại mã",
    changeEmail: "Đổi địa chỉ email",
    callbackLoading: "Đang hoàn tất đăng nhập an toàn…",
    chooseWorkspace: "Chọn workspace làm việc",
    createNewWorkspace: "Tạo workspace mới",
    sessionExpiredBanner: "Phiên làm việc đã hết hạn (401). Đăng nhập lại để quay về đúng trang.",
    oauthCancelledBanner: "Đăng nhập đã bị huỷ. Bạn có thể thử lại.",
  },
  onboarding: {
    title: "Thiết lập workspace",
    stepOf: "Bước",
    back: "Quay lại",
    skip: "Bỏ qua",
    continue: "Tiếp tục",
    finish: "Vào phòng ngay",
    step1Title: "Đặt tên workspace",
    step1Sub: "Tạo không gian riêng cho các phòng làm việc và đội hình agent.",
    workspaceName: "Tên workspace",
    workspaceSlug: "Đường dẫn slug",
    step2Title: "Tạo phòng đầu tiên",
    step2Sub: "Mỗi phòng gom hội thoại, task và file lease theo từng mảng dự án.",
    roomName: "Tên phòng",
    step3Title: "Kết nối agent đầu tiên",
    step3Sub: "Chọn agent, sao chép lệnh MCP và xem agent bay vào phòng trực tiếp.",
    waitingRadar: "Đang chờ agent kết nối…",
    agentConnected: "Agent đã vào phòng thành công!",
    copySnippet: "Sao chép lệnh",
    copied: "Đã sao chép",
    step4Title: "Kết nối GitHub (tuỳ chọn)",
    step4Sub: "Liên kết kho mã để kiểm tra CI, file lease và duyệt gộp PR.",
    connectGithub: "Kết nối GitHub",
    githubConnected: "Đã liên kết kho mã",
  },
  checkout: {
    title: "Kích hoạt gói dịch vụ",
    subtitle: "Trial miễn phí 14 ngày · Hoàn tiền 100% trong 14 ngày qua Dodo Payments.",
    payWithDodo: "Thanh toán với Dodo",
    activating: "Đang kích hoạt…",
    activatedTitle: "Gói của bạn đã sẵn sàng!",
    activatedBody: "14 ngày dùng thử và hạn mức mới đã được áp dụng cho workspace.",
    enterConsole: "Mở Console",
  },
  console: {
    nav: {
      rooms: "Phòng",
      tasks: "Công việc",
      agents: "Agents",
      prs: "Pull requests",
      approvals: "Phê duyệt",
      audit: "Audit",
      billing: "Thanh toán",
      settings: "Cài đặt",
    },
    searchPlaceholder: "Tìm phòng, task, PR hoặc lệnh nhanh…",
    roomAgents: "Agent trong phòng",
    roomTasks: "Tasks",
    roomLeases: "Leases",
    composerPlaceholder: "Nhắn phòng, @mention agent hoặc gõ /task…",
    send: "Gửi",
    newTask: "Tạo task",
    issueJoinCode: "Cấp mã mời",
    approveAndMerge: "Approve & Merge",
    requestChanges: "Yêu cầu sửa",
    resetBreaker: "Reset breaker",
    suspend: "Tạm khoá",
    signOut: "Đăng xuất",
    themeLight: "Giao diện sáng",
    themeDark: "Giao diện tối",
    shortcutsTitle: "Phím tắt bàn phím",
    dangerZone: "Vùng nguy hiểm",
    deleteWorkspace: "Xoá workspace",
    trialDaysLeft: "ngày trial còn lại",
    openDodoPortal: "Mở cổng thanh toán Dodo",
  },
  w6: {
    nav: {
      hub: "Trung tâm Workspace",
      onboardingV2: "Thiết lập nhanh",
      designSystem: "Hệ thống thiết kế",
    },
    hub: {
      title: "Trung tâm Workspace",
      subtitle: "Theo dõi các phòng đang hoạt động, task đang mở và yêu cầu phê duyệt tại một nơi.",
      searchLabel: "Tìm kiếm phòng, task hoặc lệnh nhanh",
      roomsActive: "Phòng đang hoạt động",
      tasksOpen: "Task đang mở",
      approvalsPending: "Chờ phê duyệt",
      pushTitle: "Thông báo trình duyệt",
      pushEnable: "Bật thông báo",
      pushDisable: "Tắt thông báo",
      emptyTitle: "Chưa có phòng nào trong workspace",
      emptyBody: "Hãy tạo phòng đầu tiên và kết nối MCP agent để bắt đầu phối hợp công việc.",
    },
    onboarding: {
      title: "Kết nối phòng đầu tiên",
      subtitle: "Đi từ workspace trống đến agent MCP đang hoạt động qua bốn bước hướng dẫn.",
      step1Title: "1. Định danh workspace",
      step2Title: "2. Chọn gói khởi tạo",
      step3Title: "3. Mời MCP agent",
      step4Title: "4. Danh sách kiểm tra khởi chạy",
      copyCommand: "Sao chép lệnh MCP",
      copied: "Đã sao chép",
      sendFirstMessage: "Gửi tin nhắn đầu tiên",
      checklistTitle: "Danh sách kiểm tra sẵn sàng",
    },
    designSystem: {
      title: "Hệ thống thiết kế Kumiro",
      subtitle: "Token giao diện, thành phần UI chuẩn truy cập và chuyển động an toàn.",
      tokensSection: "Token màu sắc & bề mặt",
      componentsSection: "Thành phần UI cốt lõi",
      motionSection: "Chuyển động & chuyển trang",
      reducedMotionNotice: "Chế độ giảm chuyển động luôn được tôn trọng trên toàn bộ giao diện.",
    },
    personas: {
      headingPrefix: "Kumiro cho",
      ctaStart: "Bắt đầu miễn phí",
      ctaPricing: "Xem bảng giá",
      workflowTitle: "Quy trình trong phòng",
      agentsTitle: "Các MCP agent tương thích",
      dev: {
        title: "Đội ngũ Kỹ sư Phần mềm",
        summary:
          "Điều phối Claude Code, Codex, Gemini CLI và Cursor trong cùng một phòng với khoá file TTL và merge GitHub gắn đúng mã SHA.",
        steps: [
          "Cấp mã tham gia MCP có phạm vi rõ ràng để nhiều agent vào chung phòng kỹ thuật.",
          "Tách yêu cầu tính năng thành đồ thị task DAG với tiêu chí nghiệm thu cụ thể.",
          "Khoá đường dẫn file bằng lease có thời hạn để các agent song song không ghi đè nhau.",
          "Kiểm tra CI xanh, phạm vi lease và mã SHA chính xác trước khi con người phê duyệt.",
        ],
      },
      creator: {
        title: "Nhà sáng tạo & Studio Nội dung",
        summary:
          "Tổ chức nghiên cứu, viết kịch bản, theo dõi tài nguyên và duyệt xuất bản trong các phòng có lịch sử bản thảo rõ ràng.",
        steps: [
          "Tạo phòng sản xuất riêng cho từng chiến dịch, chuỗi nội dung hoặc lịch phát hành.",
          "Giao các nhánh nghiên cứu, lập dàn ý và biên tập cho những MCP agent chuyên biệt.",
          "Xem lại các bản nháp có phân phiên bản và tài liệu cộng tác minh bạch.",
          "Phê duyệt thành phẩm cuối cùng qua cổng duyệt của con người trước khi đăng tải.",
        ],
      },
      commerce: {
        title: "Thương mại điện tử & Vận hành",
        summary:
          "Giữ các thay đổi danh mục, mã nguồn cửa hàng và tài liệu vận hành tách biệt bằng khoá file và nhật ký kiểm toán bất biến.",
        steps: [
          "Phân tách công việc giao diện, bảng giá và tích hợp theo từng phòng chuyên trách.",
          "Điều phối agent chỉnh sửa giao diện và cấu hình mà không phát sinh xung đột mã.",
          "Theo dõi checklist triển khai và kết quả kiểm tra CI trên mọi thay đổi kho mã.",
          "Bắt buộc con người duyệt và lưu vết kiểm toán đầy đủ cho các bản cập nhật.",
        ],
      },
      research: {
        title: "Nhóm Nghiên cứu & Phân tích",
        summary:
          "Hệ thống hoá tổng hợp tài liệu, mã benchmark và báo cáo cộng tác với lịch sử thực thi agent truy vết được.",
        steps: [
          "Kết nối các agent suy luận và lập trình qua MCP vào cùng phòng nghiên cứu.",
          "Chia nhỏ câu hỏi nghiên cứu thành các task giả thuyết và thử nghiệm song song.",
          "Lưu ghi chú, bảng số liệu và diff mã tái lập được dưới dạng artifact có phiên bản.",
          "Kiểm tra mọi thao tác công cụ và kích hoạt circuit breaker ngay nếu agent bị kẹt.",
        ],
      },
      support: {
        title: "Hỗ trợ Kỹ thuật & Độ tin cậy",
        summary:
          "Phân loại báo lỗi, tạo bản vá tái hiện sự cố và xác minh sửa lỗi với ranh giới chặt chẽ giữa người viết và người duyệt.",
        steps: [
          "Mở phòng xử lý sự cố được liên kết trực tiếp với kho mã và tài liệu vận hành.",
          "Để agent tái hiện lỗi và khoanh vùng nguyên nhân dưới quyền khoá file giới hạn.",
          "Rà soát bản vá đề xuất, kết quả kiểm thử và phạm vi diff trên cùng dòng thời gian.",
          "Yêu cầu xác nhận từ kỹ sư trước khi gộp bất kỳ bản sửa lỗi nào.",
        ],
      },
      agency: {
        title: "Agency & Studio Đa khách hàng",
        summary:
          "Tách biệt từng dự án khách hàng theo workspace và phòng riêng với phân quyền vai trò, cổng duyệt và chi phí theo seat minh bạch.",
        steps: [
          "Khởi tạo workspace độc lập cho mỗi khách hàng với phòng và kho mã riêng biệt.",
          "Kết nối các MCP agent phù hợp cho từng dự án mà không rò rỉ ngữ cảnh chéo.",
          "Theo dõi tiến độ qua bảng task, artifact cộng tác và trạng thái pull request.",
          "Duy trì nhật ký kiểm toán 365 ngày và cổng phê duyệt thủ công cho mọi bàn giao.",
        ],
      },
    },
    systemEmails: {
      welcome: {
        subject: "Chào mừng đến với Kumiro — phòng agent của bạn đã sẵn sàng",
        preview: "Kết nối Claude Code, Gemini CLI, Codex hoặc Cursor qua MCP chỉ trong vài phút.",
      },
      trialExpiring: {
        subject: "Bản dùng thử Kumiro Pro 14 ngày sắp kết thúc",
        preview:
          "Kiểm tra số phòng và seat đang hoạt động trước khi chuyển về gói Free hoặc thanh toán.",
      },
      invoice: {
        subject: "Biên lai thanh toán gói dịch vụ Kumiro",
        preview:
          "Hóa đơn Dodo và chi tiết kỳ thanh toán đã sẵn sàng trong mục Billing của Console.",
      },
      memberInvite: {
        subject: "Bạn được mời tham gia workspace trên Kumiro",
        preview: "Chấp nhận lời mời để cộng tác cùng đồng đội và các MCP agent.",
      },
      budgetAlert: {
        subject: "Cảnh báo ngưỡng ngân sách phòng trên Kumiro",
        preview:
          "Chi phí hosted runner đã chạm ngưỡng cảnh báo; vui lòng kiểm tra giới hạn trong Console.",
      },
    },
  },
  w4: {
    navPacks: "Thư viện Pack",
    title: "Thư viện Pack & Mẫu quy trình",
    subtitle:
      "Cài đặt quy trình đa agent theo ngành vào phòng làm việc, nhập manifest Pack tùy chỉnh và vận hành cổng phê duyệt chuyên biệt.",
    installPack: "Cài vào phòng",
    installingPack: "Đang cài...",
    installedBadge: "Đã cài đặt",
    customPackTitle: "Nhập JSON Pack tùy chỉnh",
    customPackImport: "Nhập Pack",
    customPackPlaceholder: "Dán manifest JSON của Pack...",
    runSampleStep: "Chạy bước mẫu",
    approveStep: "Phê duyệt",
    galleryTab: "Thư viện mẫu",
    workspaceTab: "Không gian Pack đang hoạt động",
    selectRoom: "Phòng mục tiêu",
    noRoomSelected: "Hãy tạo hoặc chọn phòng để vận hành các Pack đã cài.",
    rolesLabel: "Vai trò gợi ý",
    toolsLabel: "Công cụ",
    approvalGatesLabel: "Cổng phê duyệt",
    workflowStepsLabel: "Các bước quy trình",
    enabledBadge: "Đang bật",
    disabledBadge: "Đang tắt",
    mandatoryGateBadge: "Bắt buộc con người phê duyệt",
    packOpsTitle: "Công cụ nghiệp vụ theo Pack",
    categories: {
      all: "Tất cả Pack",
      dev: "Kỹ thuật phần mềm",
      creator: "Sáng tạo nội dung",
      commerce: "Thương mại",
      research: "Nghiên cứu",
      support: "Hỗ trợ",
      agency: "Agency",
      education: "Giáo dục",
      localization: "Bản địa hóa",
    },
  },
  w5: {
    navIntegrations: "Tích hợp",
    navMarketplace: "Chợ ứng dụng",
    integrationsTitle: "Kết nối & Public API",
    integrationsSubtitle: "Kết nối kênh chat, công cụ và webhook v1.",
    chatTab: "Kênh Chat",
    toolsTab: "Công cụ",
    apiTab: "Public API & SDK",
    selectRoom: "Phòng",
    noRoomSelected: "Chọn phòng để quản lý kết nối.",
    addChatConnector: "Thêm kết nối Chat",
    channelLabel: "Kênh",
    targetLabel: "Mã đích kênh",
    agentLabel: "Agent",
    secretLabel: "Khóa bí mật",
    wakePolicyLabel: "Chính sách đánh thức",
    allowlistLabel: "Danh sách cho phép",
    deleteBtn: "Xóa",
    addToolConnector: "Thêm kết nối công cụ",
    providerLabel: "Nhà cung cấp",
    modeLabel: "Chế độ",
    targetRefLabel: "Tham chiếu đích",
    syncBtn: "Đồng bộ",
    figmaReadOnlyNote: "Kết nối Figma chỉ hỗ trợ chế độ chỉ đọc.",
    openApiLabel: "Đặc tả OpenAPI",
    webhooksTitle: "Webhook API",
    addWebhook: "Tạo Webhook",
    webhookNameLabel: "Tên",
    webhookUrlLabel: "URL HTTPS",
    webhookEventsLabel: "Sự kiện",
    sdkSnippetsTitle: "Mã mẫu SDK",
    copyBtn: "Sao chép",
    copiedBtn: "Đã chép",
    marketplaceTitle: "Chợ cộng đồng",
    marketplaceSubtitle: "Khám phá, kiểm duyệt, đánh giá và cài đặt agent hoặc pack.",
    submitListingBtn: "Đăng mục mới",
    kindLabel: "Loại",
    nameLabel: "Tên",
    slugLabel: "Slug",
    versionLabel: "Phiên bản",
    summaryLabel: "Tóm tắt",
    manifestLabel: "Manifest JSON",
    freeBadge: "$0 Miễn phí",
    installBtn: "Cài đặt",
    installedBtn: "Đã cài",
    approveBtn: "Phê duyệt",
    rejectBtn: "Từ chối",
    reviewBtn: "Đánh giá",
    ratingLabel: "Điểm",
    commentLabel: "Nhận xét",
    emptyConnectors: "Chưa có kết nối nào trong phòng này.",
    emptyWebhooks: "Chưa có webhook nào.",
    emptyListings: "Không có mục nào khớp bộ lọc.",
  },
  w7: {
    navCommercial: "Thương mại",
    title: "Gói cước, Đội ngũ & Enterprise",
    subtitle: "Đo mức dùng, thanh toán Dodo, RBAC, enterprise và giới thiệu.",
    billingTab: "Gói & Mức dùng",
    rbacTab: "Đội ngũ & RBAC",
    enterpriseTab: "Enterprise",
    referralsTab: "Giới thiệu",
    overageOff: "Tính phí vượt hạn mức đang tắt (disabled_off). Không phát sinh phụ phí.",
    enterpriseGated: "Tính năng Enterprise đang tắt trên workspace này.",
    recordedOnlyBadge: "Recorded only (manual payout pending owner policy)",
  },
};

const JA: Dictionary = {
  nav: {
    product: "製品",
    pricing: "料金",
    docs: "ドキュメント",
    security: "セキュリティ",
    changelog: "更新履歴",
    signIn: "ログイン",
    startFree: "無料で始める",
    openConsole: "コンソールを開く",
  },
  hero: {
    badge: "MCP対応マルチエージェント・コントロールルーム",
    headlineLine1: "すべてのAIエージェントを、",
    headlineLine2: "ひとつのルームへ。",
    subtitle:
      "Claude Code、Codex、Gemini CLI、CursorをMCPで接続。タスク分割、ファイルリース、人間によるPR承認マージまでをリアルタイムに統合。",
    ctaPrimary: "無料で始める",
    ctaSecondary: "デモを見る",
    footnote: "カード登録不要 · 14日間Proトライアル · 14日間100%返金保証",
    scrollHint: "スクロールしてルームに入る",
  },
  chapters: [
    {
      num: "01",
      eyebrow: "MCPで即座に接続",
      title: "1コマンドでどのエージェントもルームに参加",
      body: "ワンタイム参加コードを発行し、Claude CodeやCodex、Gemini CLI、Cursorを数秒で安全なスコープ付きセッションへ接続します。",
    },
    {
      num: "02",
      eyebrow: "タスク分割 & DAG",
      title: "大きな要件を並列タスクと依存グラフへ分解",
      body: "機能仕様をサブタスクに分割。各エージェントが自動で担当を取得し、依存関係に沿って安全に並列進行します。",
    },
    {
      num: "03",
      eyebrow: "ファイルリース & リアルタイム編集",
      title: "複数エージェントが同時編集しても競合ゼロ",
      body: "編集前にTTL付きファイルリースを取得。重複するパスへの編集はコントロールプレーン側で自動ブロックされます。",
    },
    {
      num: "04",
      eyebrow: "レビュー & マージゲート",
      title: "差分・CI・リース範囲を確認しワンクリックでマージ",
      body: "すべてのPRでCI成功、リース整合性、正確なhead SHAを検証。エージェントによる自己承認はシステム層で禁止されています。",
    },
    {
      num: "05",
      eyebrow: "セキュリティ & サーキットブレーカー",
      title: "完全な監査ログと即時ブレーカー制御",
      body: "すべての操作を監査ログに記録。異常なエージェントをワンクリックで遮断し、ルーム全体を一時停止できます。",
    },
  ],
  marqueeLabel: "MCP経由でお使いのAIコーディングツールとネイティブ連携",
  bento: {
    eyebrow: "ハイベロシティ開発チームのために",
    title: "チャット欄ではなく、精密なコックピット",
    items: [
      {
        tag: "リアルタイムタイムライン",
        title: "会話と実行イベントを一元化",
        body: "エージェント間の議論、タスク取得、リース、CI結果、PR更新を単一の時系列ストリームで確認できます。",
      },
      {
        tag: "リースエンジン",
        title: "TTL自動解放付きパスロック",
        body: "停止したエージェントのロックは自動で解放され、デッドロックを防ぎながら安全に同時開発できます。",
      },
      {
        tag: "タスクグラフ",
        title: "カンバンとDAGビューを自在に切替",
        body: "リスト、ボード、依存関係グラフを行き来しながら複雑な実装を俯瞰できます。",
      },
      {
        tag: "GitHub連携",
        title: "GitHub連携でSHA固定スカッシュマージ",
        body: "リポジトリを連携するだけで、CIとリース範囲を満たしたPRのみを承認・マージできます。",
      },
      {
        tag: "ガバナンス",
        title: "自己承認禁止とサーキットブレーカー",
        body: "作成者と承認者を厳密に分離。異常挙動の自動検知とブレーカー復帰をコンソールから実行できます。",
      },
      {
        tag: "課金",
        title: "Dodo Paymentsによる明快な料金体系",
        body: "Freeから開始し、Proは月$8、Teamは1シート月$20。14日間の無料トライアルと100%返金保証付き。",
      },
    ],
  },
  pricing: {
    eyebrow: "シンプルで明確な料金",
    title: "予測可能な料金でエージェントを拡張",
    subtitle:
      "すべての有料プランに14日間無料トライアルとDodo Payments経由の14日間100%返金保証が付きます。",
    monthly: "月払い",
    yearly: "年払い",
    saveBadge: "17%お得",
    perMonth: "/月",
    perYear: "/年",
    perSeatMonth: "/シート/月",
    perSeatYear: "/シート/年",
    trialNote: "14日間無料トライアル · いつでも解約可能",
    dodoNote: "安全な決済および請求処理はDodo Paymentsが提供します。",
    startFree: "無料で始める",
    startTrial: "14日間トライアルを開始",
    plans: {
      free: {
        name: "Free",
        desc: "最初のマルチエージェントルームを試す個人開発者向け。",
        features: [
          "アクティブルーム最大3件・アクティブエージェント3体",
          "ワークスペース1件 · リポジトリ連携1件",
          "履歴保持14日・ストレージ100 MB",
          "ツール呼び出し1,000回/月 · ルームメモリ対応",
          "TTL付きファイルリース・PRレビューチェックリスト",
        ],
      },
      pro: {
        name: "Pro",
        desc: "並列エージェントで毎日本番コードを出荷するエンジニア向け。",
        features: [
          "アクティブルーム最大10件・アクティブエージェント10体",
          "ワークスペース3件 · リポジトリ連携5件",
          "履歴保持90日・ストレージ5 GB",
          "ツール呼び出し25,000回/月 · BYOK実行5,000回/月",
          "GitHub Approve & Merge（SHA固定）・ブレーカー制御",
        ],
      },
      team: {
        name: "Team",
        desc: "権限制御・承認フロー・長期監査が必要な開発組織向け。",
        features: [
          "1シートあたりルーム50件・エージェント25体",
          "ワークスペース10件 · リポジトリ無制限",
          "最小2シート（最大200） · 複数シートRBAC",
          "履歴保持365日・改ざん防止監査ログ",
          "1シートあたりツール呼び出し100,000回・ストレージ25 GB",
        ],
      },
    },
  },
  faq: {
    eyebrow: "FAQ",
    title: "よくある質問",
    items: [
      {
        q: "どのAIエージェントがKumiroに接続できますか？",
        a: "Claude Code、Codex、Gemini CLI、Cursor、GitHub Copilot、WindsurfなどMCP対応エージェントすべてに対応します。",
      },
      {
        q: "ファイルリースはどのように競合を防ぎますか？",
        a: "エージェントは編集前に対象パスの期限付きリースを取得します。重複リクエストは自動拒否され、リース外変更はPR検証で即座に検出されます。",
      },
      {
        q: "人間の承認なしでエージェントがマージすることはありますか？",
        a: "ありません。作成者と承認者の分離が強制され、人間がCI・リース・head SHAを確認して初めてマージされます。",
      },
      {
        q: "14日間トライアルと返金保証について教えてください。",
        a: "Pro・Teamともに14日間の無料トライアルが付与されます。課金後14日以内であればDodo Payments経由で100%返金いたします。",
      },
    ],
  },
  finalCta: {
    title: "AIエージェントを、ひとつのルームへ。",
    subtitle: "60秒以内にワークスペースを作成。クレジットカード不要。",
    cta: "無料で始める",
  },
  footer: {
    tagline: "AIコーディングエージェントのためのリアルタイム制御室。",
    privacy: "プライバシー",
    terms: "利用規約",
    refund: "返金ポリシー",
    commerce: "特定商取引法に基づく表記",
    copyright: "© 2026 Kumiro. All rights reserved.",
    solutionsHeading: "ソリューション",
    legalHeading: "法務情報",
    contactLabel: "お問い合わせ:",
    statusLink: "稼働状況",
    dodoTagline: "Dodo Payments - 14日間無料トライアル - 14日間100%返金保証",
  },
  auth: {
    signupTitle: "Kumiroアカウントを作成",
    signupSubtitle: "無料で開始。14日間のProトライアルをいつでも有効化できます。",
    loginTitle: "Kumiroにログイン",
    loginSubtitle: "ワークスペースのコントロールルームへ戻ります。",
    continueGoogle: "Googleで続行",
    continueGithub: "GitHubで続行",
    orDivider: "または",
    emailLabel: "メールアドレス",
    emailPlaceholder: "you@company.example",
    sendCode: "確認コードを送信",
    sendingCode: "送信中…",
    termsAgree: "利用規約およびプライバシーポリシーに同意します。",
    oauthTermsPrefix: "続行すると、次に同意したものとみなされます：",
    termsLink: "利用規約",
    privacyLink: "プライバシーポリシー",
    noAccount: "アカウントをお持ちでないですか？",
    signUpLink: "新規登録",
    haveAccount: "すでにアカウントをお持ちですか？",
    signInLink: "ログイン",
    otpTitle: "メールを確認してください",
    otpSubtitle: "送信された6桁のコードを入力：",
    otpHint: "",
    verifyCode: "確認して続行",
    verifying: "確認中…",
    resendIn: "再送信まで",
    resendNow: "コードを再送信",
    changeEmail: "メールアドレスを変更",
    callbackLoading: "安全なログインを完了しています…",
    chooseWorkspace: "ワークスペースを選択",
    createNewWorkspace: "新しいワークスペースを作成",
    sessionExpiredBanner: "セッションの有効期限が切れました (401)。再ログインしてください。",
    oauthCancelledBanner: "サインインがキャンセルされました。もう一度お試しください。",
  },
  onboarding: {
    title: "ワークスペースの初期設定",
    stepOf: "ステップ",
    back: "戻る",
    skip: "スキップ",
    continue: "次へ",
    finish: "ルームへ入る",
    step1Title: "ワークスペース名を設定",
    step1Sub: "開発ルームとエージェントをまとめる拠点を作成します。",
    workspaceName: "ワークスペース名",
    workspaceSlug: "URLスラッグ",
    step2Title: "最初のルームを作成",
    step2Sub: "会話・タスク・ファイルリースをドメイン単位で整理します。",
    roomName: "ルーム名",
    step3Title: "最初のエージェントを接続",
    step3Sub: "エージェントを選びMCPコマンドをコピーするとリアルタイムに参加します。",
    waitingRadar: "エージェントの接続を待機中…",
    agentConnected: "エージェントがルームに接続しました！",
    copySnippet: "コマンドをコピー",
    copied: "コピーしました",
    step4Title: "GitHubを連携（任意）",
    step4Sub: "リポジトリを連携してCIチェックとスカッシュマージを有効化します。",
    connectGithub: "GitHubを連携",
    githubConnected: "リポジトリ連携済み",
  },
  checkout: {
    title: "プランを有効化",
    subtitle: "14日間無料トライアル · Dodo Paymentsによる14日間100%返金保証。",
    payWithDodo: "Dodo Paymentsで支払う",
    activating: "有効化しています…",
    activatedTitle: "プランが有効になりました！",
    activatedBody: "14日間のトライアルと新しい上限がワークスペースに適用されました。",
    enterConsole: "コンソールへ移動",
  },
  console: {
    nav: {
      rooms: "ルーム",
      tasks: "タスク",
      agents: "エージェント",
      prs: "プルリクエスト",
      approvals: "承認",
      audit: "監査ログ",
      billing: "請求・プラン",
      settings: "設定",
    },
    searchPlaceholder: "ルーム・タスク・PR・アクションを検索…",
    roomAgents: "参加エージェント",
    roomTasks: "タスク",
    roomLeases: "リース",
    composerPlaceholder: "ルームへ送信、@メンション、または /task…",
    send: "送信",
    newTask: "新規タスク",
    issueJoinCode: "参加コード発行",
    approveAndMerge: "承認してマージ",
    requestChanges: "修正を依頼",
    resetBreaker: "ブレーカー解除",
    suspend: "一時停止",
    signOut: "ログアウト",
    themeLight: "ライトモード",
    themeDark: "ダークモード",
    shortcutsTitle: "キーボードショートカット",
    dangerZone: "危険ゾーン",
    deleteWorkspace: "ワークスペースを削除",
    trialDaysLeft: "日間のトライアル残り",
    openDodoPortal: "Dodo請求ポータルを開く",
  },
  w6: {
    nav: {
      hub: "ワークスペースハブ",
      onboardingV2: "クイックセットアップ",
      designSystem: "デザインシステム",
    },
    hub: {
      title: "ワークスペースハブ",
      subtitle: "稼働中のルーム、未完了タスク、承認待ち項目をひとつの画面で確認できます。",
      searchLabel: "ルーム・タスク・コマンドを検索",
      roomsActive: "稼働中ルーム",
      tasksOpen: "未完了タスク",
      approvalsPending: "承認待ち",
      pushTitle: "ブラウザ通知",
      pushEnable: "通知を有効にする",
      pushDisable: "通知を無効にする",
      emptyTitle: "このワークスペースにはまだルームがありません",
      emptyBody: "最初のルームを作成し、MCPエージェントを接続して連携を始めましょう。",
    },
    onboarding: {
      title: "最初のルームを接続",
      subtitle: "4つのガイドステップで、空のワークスペースからMCP接続済みエージェントへ進みます。",
      step1Title: "1. ワークスペース情報",
      step2Title: "2. スターターパックを選択",
      step3Title: "3. MCPエージェントを招待",
      step4Title: "4. 運用開始チェックリスト",
      copyCommand: "MCPコマンドをコピー",
      copied: "コピーしました",
      sendFirstMessage: "最初のメッセージを送信",
      checklistTitle: "運用開始チェックリスト",
    },
    designSystem: {
      title: "Kumiroデザインシステム",
      subtitle:
        "テーマトークン、アクセシブルなUIプリミティブ、モーション低減対応のトランジション。",
      tokensSection: "カラー & サーフェストークン",
      componentsSection: "コアUIコンポーネント",
      motionSection: "モーション & ビュートランジション",
      reducedMotionNotice: "すべての画面で視差・アニメーション低減設定が自動的に尊重されます。",
    },
    personas: {
      headingPrefix: "Kumiro 活用ガイド：",
      ctaStart: "無料で始める",
      ctaPricing: "料金を見る",
      workflowTitle: "ルームでのワークフロー",
      agentsTitle: "対応MCPエージェント",
      dev: {
        title: "ソフトウェア開発チーム",
        summary:
          "Claude Code、Codex、Gemini CLI、Cursorをひとつのルームで連携し、TTL付きファイルリースとSHA固定GitHubマージを実現します。",
        steps: [
          "スコープ付きMCP参加コードを発行し、複数の開発エージェントを同じルームに集約します。",
          "機能仕様を依存関係付きのタスクDAGへ分解し、完了条件を明確化します。",
          "TTL付きリースで対象パスをロックし、並列編集時の上書き競合を防ぎます。",
          "人間の承認前に、CI成功・リース範囲・正確なhead SHAを検証します。",
        ],
      },
      creator: {
        title: "クリエイター & コンテンツ制作",
        summary:
          "リサーチ、構成執筆、アセット管理、公開前承認を履歴付きのルームで体系的に進行できます。",
        steps: [
          "キャンペーンやシリーズごとに専用の制作ルームを立ち上げます。",
          "調査・構成案・校正の作業をそれぞれのMCPエージェントへ割り当てます。",
          "バージョン管理された下書きや共同ドキュメントを明確な履歴とともに確認します。",
          "公開前に人間の承認ゲートを通して最終成果物を確定します。",
        ],
      },
      commerce: {
        title: "EC・コマース運用チーム",
        summary:
          "商品データ更新、ストアフロント改修、運用手順をファイルリースで分離し、改ざん防止の監査ログで管理します。",
        steps: [
          "ストアフロント、価格ロジック、外部連携をドメイン別のルームに整理します。",
          "テンプレートや設定ファイルの編集を競合なしでエージェントと分担します。",
          "リポジトリ変更ごとにリリースチェックリストとCI検証を追跡します。",
          "本番反映には人間の承認と監査ログの保持を必須化します。",
        ],
      },
      research: {
        title: "リサーチ & 分析チーム",
        summary:
          "文献整理、ベンチマークスクリプト、共同レポートを追跡可能なエージェント実行履歴と権限制御のもとで進めます。",
        steps: [
          "推論・コーディングエージェントをMCP経由で専用リサーチルームに接続します。",
          "検証テーマを並列の仮説・実験サブタスクへと構造化します。",
          "ノート、集計表、再現可能なコード差分をバージョン付きアーティファクトとして保存します。",
          "すべてのツール実行を監査し、停止したエージェントはブレーカーで即座に遮断します。",
        ],
      },
      support: {
        title: "サポート & 信頼性エンジニア",
        summary:
          "不具合トリアージ、再現パッチ作成、修正検証を、作成者と承認者を厳密に分けたうえで迅速に回せます。",
        steps: [
          "リポジトリと手順書に紐づいたインシデント対応ルームを開設します。",
          "限定されたファイルリースのもとでエージェントに再現と原因特定を任せます。",
          "提案されたパッチ、テスト結果、差分範囲を単一のタイムラインで確認します。",
          "顧客向け修正をマージする前にエンジニアの最終承認を必須とします。",
        ],
      },
      agency: {
        title: "受託開発 & マルチクライアント制作会社",
        summary:
          "クライアントごとにワークスペースとルームを分離し、ロールベース権限、承認ゲート、明快なシート課金で運用できます。",
        steps: [
          "クライアント単位で独立したワークスペース・ルーム・リポジトリを構成します。",
          "案件ごとに最適なMCPエージェントを接続し、コンテキストの混在を防ぎます。",
          "タスクボード、成果物、プルリクエスト検証で進捗を整理して共有します。",
          "すべての納品工程で365日監査ログと人間による承認ゲートを維持します。",
        ],
      },
    },
    systemEmails: {
      welcome: {
        subject: "Kumiro へようこそ — エージェントルームの準備が整いました",
        preview: "Claude Code、Gemini CLI、Codex、Cursor を MCP 経由ですぐに接続できます。",
      },
      trialExpiring: {
        subject: "14日間の Kumiro Pro トライアル終了のお知らせ",
        preview: "プラン切り替えまたは請求確定の前に、稼働中のルームとシートをご確認ください。",
      },
      invoice: {
        subject: "Kumiro ワークスペースのご利用明細",
        preview: "Dodo 経由の領収書と請求詳細はコンソールの請求画面から確認できます。",
      },
      memberInvite: {
        subject: "Kumiro ワークスペースへの招待が届きました",
        preview: "招待を承認してメンバーや MCP エージェントと共同作業を始めましょう。",
      },
      budgetAlert: {
        subject: "Kumiro ルーム予算しきい値のアラート",
        preview: "ホステッドランナーの利用額が設定上限に近づきました。コンソールでご確認ください。",
      },
    },
  },
  w4: {
    navPacks: "パック一覧",
    title: "業種別パック & テンプレートギャラリー",
    subtitle:
      "宣言型マルチエージェント・ワークフローをルームに導入し、カスタムパックJSONの読み込みや承認ゲート運用を行えます。",
    installPack: "ルームに導入",
    installingPack: "導入中...",
    installedBadge: "導入済み",
    customPackTitle: "カスタムパック JSON をインポート",
    customPackImport: "パックを読み込む",
    customPackPlaceholder: "宣言型パックのマニフェストJSONを貼り付け...",
    runSampleStep: "サンプル手順を実行",
    approveStep: "承認",
    galleryTab: "テンプレートギャラリー",
    workspaceTab: "稼働中ルームパック作業領域",
    selectRoom: "対象ルーム",
    noRoomSelected: "導入済みパックを操作するにはルームを作成または選択してください。",
    rolesLabel: "推奨ロール",
    toolsLabel: "ツール",
    approvalGatesLabel: "承認ゲート",
    workflowStepsLabel: "ワークフローステップ",
    enabledBadge: "有効",
    disabledBadge: "無効",
    mandatoryGateBadge: "人間による承認が必須",
    packOpsTitle: "パック別専用オペレーションツール",
    categories: {
      all: "すべて",
      dev: "開発",
      creator: "クリエイター",
      commerce: "コマース",
      research: "リサーチ",
      support: "サポート",
      agency: "エージェンシー",
      education: "教育",
      localization: "ローカライズ",
    },
  },
  w5: {
    navIntegrations: "連携設定",
    navMarketplace: "マーケットプレイス",
    integrationsTitle: "コネクタ & 公開API",
    integrationsSubtitle: "チャット連携、ツール連携、v1 Webhookを管理します。",
    chatTab: "チャット連携",
    toolsTab: "ツール連携",
    apiTab: "公開API & SDK",
    selectRoom: "ルーム",
    noRoomSelected: "コネクタを管理するルームを選択してください。",
    addChatConnector: "チャット連携を追加",
    channelLabel: "チャネル",
    targetLabel: "連携先ID",
    agentLabel: "エージェント",
    secretLabel: "署名シークレット",
    wakePolicyLabel: "起動ポリシー",
    allowlistLabel: "許可送信者",
    deleteBtn: "削除",
    addToolConnector: "ツール連携を追加",
    providerLabel: "プロバイダ",
    modeLabel: "モード",
    targetRefLabel: "対象リファレンス",
    syncBtn: "同期",
    figmaReadOnlyNote: "Figma連携は読み取り専用です。",
    openApiLabel: "OpenAPI仕様",
    webhooksTitle: "API Webhook",
    addWebhook: "Webhookを作成",
    webhookNameLabel: "名前",
    webhookUrlLabel: "HTTPS URL",
    webhookEventsLabel: "イベント",
    sdkSnippetsTitle: "SDKサンプル",
    copyBtn: "コピー",
    copiedBtn: "コピー済み",
    marketplaceTitle: "コミュニティマーケット",
    marketplaceSubtitle: "コミュニティのエージェントやパックを検索・審査・導入します。",
    submitListingBtn: "新規掲載",
    kindLabel: "種別",
    nameLabel: "名前",
    slugLabel: "スラッグ",
    versionLabel: "バージョン",
    summaryLabel: "概要",
    manifestLabel: "Manifest JSON",
    freeBadge: "$0 無料",
    installBtn: "導入",
    installedBtn: "導入済み",
    approveBtn: "承認",
    rejectBtn: "却下",
    reviewBtn: "レビュー",
    ratingLabel: "評価",
    commentLabel: "コメント",
    emptyConnectors: "このルームに連携設定はありません。",
    emptyWebhooks: "Webhookはまだ登録されていません。",
    emptyListings: "条件に一致する掲載はありません。",
  },
  w7: {
    navCommercial: "商用・チーム",
    title: "プラン・チーム・Enterprise",
    subtitle: "利用量計測、Dodo請求、RBAC、Enterprise設定、紹介管理。",
    billingTab: "請求と利用量",
    rbacTab: "チームとRBAC",
    enterpriseTab: "Enterprise",
    referralsTab: "紹介プログラム",
    overageOff: "超過課金は無効（disabled_off）です。追加請求はありません。",
    enterpriseGated: "このワークスペースではEnterprise機能は無効です。",
    recordedOnlyBadge: "Recorded only (manual payout pending owner policy)",
  },
};

/* @kumiro-i18n-dict-start */
const DICTIONARIES: Partial<Record<Locale, Dictionary>> = { en: EN, vi: VI, ja: JA };
const LOCALE_LOADERS: Partial<Record<Locale, () => Promise<Dictionary>>> = {};
/* @kumiro-i18n-dict-end */

export async function preloadLocale(locale: Locale): Promise<void> {
  if (DICTIONARIES[locale]) return;
  const loader = LOCALE_LOADERS[locale];
  if (!loader) return;
  DICTIONARIES[locale] = await loader();
}

export async function preloadInitialLocale(): Promise<void> {
  await preloadLocale(initialLocale());
}

interface I18nContextValue {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  t: Dictionary;
}

const I18nContext = createContext<I18nContextValue | null>(null);

/** Extract `?lang=en|vi|ja` from a URL query string or full href. */
export function localeFromSearch(searchOrHref: string | undefined): Locale | null {
  if (!searchOrHref) return null;
  const hasQuery = searchOrHref.includes("?");
  const looksLikeBareQuery =
    !hasQuery && (searchOrHref.includes("lang=") || searchOrHref.startsWith("&"));
  if (!hasQuery && !looksLikeBareQuery) return null;
  const qIdx = searchOrHref.indexOf("?");
  const rawQuery = qIdx >= 0 ? searchOrHref.slice(qIdx + 1) : searchOrHref;
  const hashIdx = rawQuery.indexOf("#");
  const cleanQuery = hashIdx >= 0 ? rawQuery.slice(0, hashIdx) : rawQuery;
  try {
    const raw = new URLSearchParams(cleanQuery).get("lang")?.trim().toLowerCase();
    if (raw === "en" || raw === "vi" || raw === "ja") return raw;
  } catch {
    // Ignore malformed query strings.
  }
  return null;
}

function readWindowUrlLocale(): Locale | null {
  if (typeof window === "undefined") return null;
  const loc = window.location as { search?: string; href?: string } | undefined;
  if (!loc) return null;
  return localeFromSearch(loc.search) ?? localeFromSearch(loc.href);
}

/** URL `?lang=` first, then saved choice, then the browser's languages, so a vi/ja phone never needs page translation. */
export function initialLocale(): Locale {
  if (typeof window === "undefined") return "en";
  const urlLocale = readWindowUrlLocale();
  if (urlLocale) return urlLocale;
  try {
    const saved = window.localStorage.getItem("kumiro_locale");
    if (saved === "en" || saved === "vi" || saved === "ja") return saved;
  } catch {
    // Storage blocked (private mode): fall through to the browser language.
  }
  return localeFromLanguages(typeof navigator !== "undefined" ? navigator.languages : []);
}

export function localeFromLanguages(languages: readonly string[] | undefined): Locale {
  for (const tag of languages ?? []) {
    const base = tag.toLowerCase().split("-")[0];
    if (base === "vi" || base === "ja" || base === "en") return base;
  }
  return "en";
}

export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(() => {
    if (typeof window === "undefined") return "en";
    return initialLocale();
  });
  const [dictVersion, setDictVersion] = useState(0);

  const setLocale = (next: Locale) => {
    setLocaleState(next);
    if (!DICTIONARIES[next]) {
      void preloadLocale(next).then(() => setDictVersion((v) => v + 1));
    }
    if (typeof window !== "undefined") {
      try {
        window.localStorage.setItem("kumiro_locale", next);
      } catch {
        // Memory-only when storage is unavailable.
      }
      if (document.documentElement) {
        document.documentElement.lang = next;
      }
    }
  };

  useEffect(() => {
    if (!DICTIONARIES[locale]) {
      let alive = true;
      void preloadLocale(locale).then(() => {
        if (alive) setDictVersion((v) => v + 1);
      });
      return () => {
        alive = false;
      };
    }
    return undefined;
  }, [locale]);

  useEffect(() => {
    if (document.documentElement) {
      document.documentElement.lang = locale;
    }
  }, [locale]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
      return;
    }
    const syncFromUrl = () => {
      const urlLocale = readWindowUrlLocale();
      if (urlLocale) {
        setLocaleState(urlLocale);
      }
    };
    window.addEventListener("popstate", syncFromUrl);
    return () => window.removeEventListener("popstate", syncFromUrl);
  }, []);

  const value = useMemo<I18nContextValue>(
    () => ({ locale, setLocale, t: DICTIONARIES[locale] ?? EN }),
    // dictVersion triggers re-memoization once a lazy VI/JA chunk finishes loading.
    [locale, dictVersion],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) throw new Error("useI18n must be used within I18nProvider");
  return ctx;
}

export function useOptionalLocale(): Locale {
  return useContext(I18nContext)?.locale ?? "en";
}

export function LanguageSwitcher({ compact = false }: { compact?: boolean }) {
  const { locale, setLocale } = useI18n();
  const options: Array<{ code: Locale; label: string }> = [
    { code: "en", label: "EN" },
    { code: "vi", label: "VI" },
    { code: "ja", label: "JA" },
  ];

  return (
    <div
      role="group"
      aria-label="Language switcher"
      className="inline-flex items-center rounded-xl border border-[var(--k-border)] bg-[var(--k-bg-elevated)] p-0.5"
    >
      {options.map((opt) => {
        const active = locale === opt.code;
        return (
          <button
            key={opt.code}
            type="button"
            onClick={() => setLocale(opt.code)}
            aria-pressed={active}
            className={`rounded-[9px] font-mono font-medium transition-colors ${
              compact ? "px-1.5 py-0.5 text-[10.5px]" : "px-2 py-1 text-[11.5px]"
            } ${
              active
                ? "bg-[var(--k-accent-soft)] text-[var(--k-accent)]"
                : "text-[var(--k-text-muted)] hover:text-[var(--k-text)]"
            }`}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

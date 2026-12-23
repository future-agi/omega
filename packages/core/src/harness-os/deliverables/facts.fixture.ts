/** One saved spec of every kind, exactly as the engines of version 1.9.0 wrote it. */
export const SAVED_BY_1_9_0: Readonly<Record<string, unknown>> = {
  deck: {
    version: "omega-deck-spec/v1",
    title: "Quarter review",
    subtitle: "Sales",
    theme: {
      preset: "midnight",
      mode: "light",
      palette: {
        background: "#f4f7ff",
        surface: "#ffffff",
        ink: "#0d1533",
        muted: "#5b6890",
        accent: "#3b5bdb",
        accentSoft: "rgba(59,91,219,0.10)",
        border: "rgba(13,21,51,0.12)",
      },
      headingFont:
        '"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif',
      bodyFont:
        '"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif',
    },
    slides: [
      {
        id: "s1",
        layout: "title",
        title: "Quarter review",
      },
      {
        id: "s2",
        layout: "metrics",
        title: "Figures",
        metrics: [
          {
            value: "12",
            label: "orders",
          },
        ],
      },
      {
        id: "s3",
        layout: "bullets",
        title: "Notes",
        sections: [
          {
            bullets: [
              {
                text: "One",
              },
              {
                text: "Two",
              },
            ],
          },
        ],
      },
      {
        id: "s4",
        layout: "closing",
        title: "Thanks",
      },
    ],
    metadata: {
      prompt: "a list of our orders",
      generator: "stub:test",
    },
  },
  site: {
    version: "omega-site-spec/v1",
    name: "Corner Bakery",
    tagline: "Bread every day",
    theme: {
      preset: "aurora",
      mode: "dark",
      palette: {
        background: "#0a0d1a",
        surface: "#141a2e",
        ink: "#eef2ff",
        muted: "#9aa6cc",
        accent: "#7c8cff",
        accentStrong: "#4fd1e0",
        accentSoft: "rgba(124,140,255,0.16)",
        onAccent: "#0a0d1a",
        border: "rgba(238,242,255,0.12)",
      },
      headingFont:
        '"Avenir Next", "Futura", "Century Gothic", "Trebuchet MS", var(--sans, sans-serif)',
      bodyFont:
        '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, "Helvetica Neue", sans-serif',
    },
    nav: [
      {
        label: "Why",
        href: "#sec-0-1",
      },
    ],
    pages: [
      {
        path: "/",
        sections: [
          {
            kind: "hero",
            headline: "Fresh bread",
          },
          {
            kind: "features",
            title: "Why",
            features: [
              {
                title: "Baked here",
                description: "In our own oven.",
              },
            ],
          },
          {
            kind: "footer",
            brand: "Corner Bakery",
            tagline: "Bread every day",
            copyright: "© Corner Bakery",
          },
        ],
      },
    ],
    metadata: {
      prompt: "a list of our orders",
      generator: "stub:test",
    },
  },
  sheet: {
    version: "omega-sheet-spec/v1",
    title: "Orders",
    subtitle: "All orders",
    sheets: [
      {
        name: "Orders",
        columns: [
          {
            header: "Name",
            type: "text",
          },
          {
            header: "Price",
            type: "currency",
            unit: "$",
          },
        ],
        rows: [
          ["A", 2],
          ["B", 3],
          ["Total", "=SUM(B2:B3)"],
        ],
      },
    ],
    metadata: {
      prompt: "a list of our orders",
      generator: "stub:test",
    },
  },
  viz: {
    version: "omega-viz-spec/v1",
    title: "Orders",
    subtitle: "By month",
    charts: [
      {
        id: "c1",
        type: "bar",
        title: "Orders",
        series: [
          {
            name: "Orders",
            points: [
              {
                x: "Jan",
                y: 3,
              },
              {
                x: "Feb",
                y: 5,
              },
            ],
          },
        ],
      },
    ],
    layout: {
      columns: 1,
    },
    metadata: {
      prompt: "a list of our orders",
      generator: "stub:test",
    },
  },
  doc: {
    version: "omega-doc-spec/v1",
    title: "Notice",
    subtitle: "For all",
    blocks: [
      {
        kind: "heading",
        level: 1,
        text: "Summary",
      },
      {
        kind: "paragraph",
        text: "We move on Monday.",
      },
      {
        kind: "table",
        columns: ["Day", "Room"],
        rows: [["Monday", "2"]],
      },
    ],
    metadata: {
      prompt: "a list of our orders",
      generator: "stub:test",
    },
  },
  research: {
    version: "omega-research-spec/v1",
    title: "Report",
    question: "What changed?",
    summary: "One thing changed.",
    sections: [
      {
        heading: "Change",
        findings: [
          {
            claim: "The room changed.",
            detail: "It is room 2.",
            sources: [
              {
                title: "Notice",
                url: "https://example.com/notice",
              },
            ],
          },
        ],
      },
    ],
    sources: [
      {
        title: "Notice",
        url: "https://example.com/notice",
      },
    ],
    metadata: {
      prompt: "a list of our orders",
      topic: "changed",
      generator: "stub:test",
    },
  },
  design: {
    version: "omega-design-spec/v1",
    title: "Poster",
    brief: "a list of our orders",
    concept: "Calm.",
    palette: [
      {
        name: "Blue",
        hex: "#112233",
      },
    ],
    assetPrompts: [
      {
        prompt: "A blue poster",
        caption: "Poster",
        aspectRatio: "1:1",
      },
    ],
    images: [],
    metadata: {
      prompt: "a list of our orders",
      generator: "omega-design/v1",
      imagesUnavailable: true,
    },
  },
  video: {
    version: "omega-video-spec/v1",
    title: "Clip",
    brief: "a list of our orders",
    logline: "A short clip.",
    script: "Hello.",
    shots: [
      {
        n: 1,
        description: "Door",
        prompt: "A door opens",
        durationSeconds: 4,
      },
    ],
    metadata: {
      prompt: "a list of our orders",
      generator: "omega-video/v1",
      mediaUnavailable: true,
    },
  },
  audio: {
    version: "omega-audio-spec/v1",
    title: "Greeting",
    brief: "a list of our orders",
    mode: "speech",
    script: "Hello.",
    direction: "Calm voice",
    metadata: {
      prompt: "a list of our orders",
      generator: "omega-audio/v1",
      mediaUnavailable: true,
    },
  },
  image: {
    version: "omega-image-spec/v1",
    title: "Door",
    brief: "a list of our orders",
    prompt: "A blue door",
    alt: "A door",
    metadata: {
      prompt: "a list of our orders",
      generator: "omega-image/v1",
      mediaUnavailable: true,
    },
  },
  app: {
    title: "Orders",
    tagline: "Track orders",
    entity: {
      singular: "Order",
      plural: "Orders",
      fields: [
        {
          name: "name",
          label: "Name",
          type: "text",
          required: true,
        },
      ],
    },
  },
};

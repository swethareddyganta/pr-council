import { ImageResponse } from "next/og";

export const alt = "PR Council: multi-agent code review";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

export default function Image() {
  const seats = [0, 1, 2, 3, 4].map((i) => {
    const angle = -Math.PI / 2 + (i * 2 * Math.PI) / 5;
    return { x: 60 + 42 * Math.cos(angle), y: 60 + 42 * Math.sin(angle) };
  });
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          padding: 72,
          background: "#f2f4f7",
          color: "#171b21",
          fontFamily: "sans-serif",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 20 }}>
          <svg width="80" height="80" viewBox="0 0 120 120">
            <circle cx="60" cy="60" r="15" fill="#223a75" />
            {seats.map((s, i) => (
              <circle key={i} cx={s.x} cy={s.y} r="10" fill="#223a75" opacity="0.85" />
            ))}
          </svg>
          <div style={{ fontSize: 40, fontWeight: 600 }}>PR Council</div>
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
          <div style={{ fontSize: 56, fontWeight: 500, lineHeight: 1.15, maxWidth: 1000 }}>
            Five specialist reviewers read a pull request in parallel. A lead reviewer checks their work.
          </div>
          <div style={{ fontSize: 26, color: "#5f6b7a" }}>Multi-agent code review · web app and MCP server · Groq or Claude</div>
        </div>
      </div>
    ),
    size,
  );
}

import React from "react";

export const FoundationMark: React.FC<{ size?: number }> = ({ size = 28 }) => (
  <svg
    xmlns="http://www.w3.org/2000/svg"
    width={size}
    height={size}
    viewBox="0 0 1024 1024"
    role="img"
    aria-label="Foundation"
    style={{ flexShrink: 0 }}
  >
    <defs>
      <linearGradient id="fdn-bg" x2="0.8" y2="1">
        <stop stopColor="#261f3d" />
        <stop offset="1" stopColor="#141022" />
      </linearGradient>
      <linearGradient id="fdn-left" x2="1" y2="1">
        <stop stopColor="#7660bd" />
        <stop offset="1" stopColor="#523f8d" />
      </linearGradient>
      <linearGradient id="fdn-right" x2="0" y2="1">
        <stop stopColor="#b7a6eb" />
        <stop offset="1" stopColor="#7c68c0" />
      </linearGradient>
    </defs>
    <rect x="72" y="72" width="880" height="880" rx="196" fill="url(#fdn-bg)" />
    <ellipse cx="512" cy="794" rx="222" ry="38" fill="#000" opacity="0.32" />
    <path d="M512 195 210 430 512 710V472Z" fill="url(#fdn-left)" />
    <path d="m512 195 302 235-302 280V472Z" fill="url(#fdn-right)" />
    <path d="m512 195 302 235-302 42-302-42Z" fill="#ddd4f6" />
    <path
      d="m512 195 302 235-302 280-302-280Z"
      fill="none"
      stroke="#ebe5fa"
      strokeOpacity="0.40"
      strokeWidth="3"
    />
  </svg>
);

import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Window — Autonomous intent runner",
  description: "Say the outcome. Window watches, acts, verifies, and leaves a receipt.",
  openGraph: {
    title: "Window — Say the outcome",
    description: "A bounded autonomous agent that acts once and proves the result.",
    images: [{ url: "/window-og.png", width: 1672, height: 941, alt: "Window autonomous execution flow" }],
  },
  twitter: {
    card: "summary_large_image",
    images: ["/window-og.png"],
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}

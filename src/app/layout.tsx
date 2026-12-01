import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "PropertyOS",
  description: "Property management for bodies corporate, HOAs and rentals in Namibia",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body className="antialiased">{children}</body>
    </html>
  );
}

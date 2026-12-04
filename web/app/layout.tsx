import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'payflow',
  description: 'Payment orchestration console',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}

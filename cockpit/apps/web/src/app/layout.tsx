import type { Metadata } from 'next';
import { resolveBrand } from '@cockpit/core/brand';
import './globals.css';

const brand = resolveBrand();

export const metadata: Metadata = {
  title: brand.appName,
  description: 'Plano de controle de observabilidade e custo de agentes de IA',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="pt-BR">
      <body className="min-h-screen antialiased">{children}</body>
    </html>
  );
}

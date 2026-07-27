import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // Pacotes internos sao consumidos direto do TypeScript, sem etapa de build propria.
  transpilePackages: ['@cockpit/core', '@cockpit/db', '@cockpit/ui'],
};

export default nextConfig;

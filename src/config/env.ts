function resolveJwtSecret(): string {
  const configured = process.env.JWT_SECRET?.trim();
  if (configured) return configured;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('JWT_SECRET must be configured in production.');
  }
  return 'dev-secret';
}

export const env = {
  port: Number(process.env.PORT || 4000),
  frontendUrl: (process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/$/, ''),
  jwtSecret: resolveJwtSecret(),
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '8h',
  stripe: {
    secretKey: process.env.STRIPE_SECRET_KEY || '',
    publishableKey: process.env.STRIPE_PUBLISHABLE_KEY || '',
    restrictedKey: process.env.STRIPE_RESTRICTED_KEY || '',
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET || '',
    testWebhookSecret: process.env.STRIPE_TEST_WEBHOOK_SECRET || '',
  },
  asaas: {
    apiKey: (process.env.ASAAS_API_KEY || '').trim(),
    apiUrl: (process.env.ASAAS_API_URL || '').trim(),
    tironiTechApiKey: (process.env.ASAAS_TIRONI_TECH_API_KEY || '').trim(),
    webhookToken: (process.env.ASAAS_WEBHOOK_TOKEN || '').trim(),
    tironiTechWebhookToken: (process.env.ASAAS_TIRONI_TECH_WEBHOOK_TOKEN || '').trim(),
  },
  publicApiUrl: (process.env.PUBLIC_API_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, ''),
  redisUrl: (process.env.REDIS_URL || '').trim(),
  brevoApiKey: (process.env.BREVO_API_KEY || '').trim(),
  brevoSenderEmail: (process.env.BREVO_SENDER_EMAIL || '').trim(),
};

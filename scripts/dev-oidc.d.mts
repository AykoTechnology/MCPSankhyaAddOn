export interface DevIdentity {
  oid?: string;
  sub?: string;
  tid?: string;
  upn: string;
  name: string;
  groups: string[];
}

export interface DevIssuer {
  issuer: string;
  state: { identity: DevIdentity; tamper: string; tokenRequests: number };
  close(): Promise<void>;
}

export function startDevIssuer(options: {
  port?: number;
  clientId: string;
  clientSecret: string;
  identity: DevIdentity;
  tamper?: string;
}): Promise<DevIssuer>;

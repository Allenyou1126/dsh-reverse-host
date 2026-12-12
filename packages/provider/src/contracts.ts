export type Status = 'pending' | 'trusted' | 'blocked'
export type Decision = 'trust' | 'block' | 'ignore' | 'revoke' | 'unblock'
export interface Device {
  fingerprint: string
  status: Status
  lastDisplayName: string
  online: boolean
  firstSeenAt: number
  lastSeenAt: number
  lastConnectedAt?: number
}
export interface TrustView {
  serverFingerprint: string
  devices: Device[]
}
export interface Management {
  snapshot(): TrustView
  decide(fingerprint: string, action: Decision): Promise<void>
}

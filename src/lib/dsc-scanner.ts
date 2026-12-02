import { DscCertificate } from './dsc-types';

/**
 * Hardware DSC token detection runs in the user's Windows local signing bridge
 * (http://127.0.0.1:17843). Server-side code must never return dummy or simulated
 * certificates.
 */
export async function detectAllDscTokens(): Promise<{
  tokenConnected: boolean;
  certificates: DscCertificate[];
  statusMessage: string;
  bridgeRequired: boolean;
  scannedAt: string;
}> {
  return {
    tokenConnected: false,
    certificates: [],
    bridgeRequired: true,
    statusMessage:
      'DSC hardware detection must connect directly to the local Windows DSC Signer Bridge (http://127.0.0.1:17843). Start the bridge and connect your USB DSC token.',
    scannedAt: new Date().toLocaleTimeString('en-IN'),
  };
}

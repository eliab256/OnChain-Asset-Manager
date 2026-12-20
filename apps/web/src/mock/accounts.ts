// Demo accounts (anvil default keys 1-5; 1-3 are the MultiSig owners of the local deploy).

export interface DemoAccount {
  address: string;
  label: string;
  role: "owner" | "investor";
}

export const MULTISIG_OWNERS = [
  "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
  "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
  "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
] as const;

export const MULTISIG_THRESHOLD = 2;

export const DEMO_ACCOUNTS: DemoAccount[] = [
  { address: MULTISIG_OWNERS[0], label: "Owner 1", role: "owner" },
  { address: MULTISIG_OWNERS[1], label: "Owner 2", role: "owner" },
  { address: MULTISIG_OWNERS[2], label: "Owner 3", role: "owner" },
  { address: "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65", label: "Investor A", role: "investor" },
  { address: "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc", label: "Investor B", role: "investor" },
];

export function sameAddress(a: string | null | undefined, b: string | null | undefined): boolean {
  return !!a && !!b && a.toLowerCase() === b.toLowerCase();
}

export function isMultisigOwner(address: string | null): boolean {
  return MULTISIG_OWNERS.some((o) => sameAddress(o, address));
}

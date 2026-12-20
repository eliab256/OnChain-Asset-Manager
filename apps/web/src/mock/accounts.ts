// Demo accounts (anvil default keys 1-5; 1-3 are the MultiSig owners of the local deploy) and the personal data each one would see.
import { INDEXES, MOCK_NOW, type IndexInfo } from "./market";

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

const DAY = 86_400_000;

function idx(n: number): IndexInfo {
  const i = INDEXES[n];
  if (!i) throw new Error(`mock index ${n} missing`);
  return i;
}

export interface Allowance {
  id: string;
  index: IndexInfo;
  spender: string;
  spenderName: string | null;
  /** null = type(uint256).max */
  amount: number | null;
  approvedAt: number;
  tx: string;
}

const ALLOWANCES: Record<string, Allowance[]> = {
  "0x15d34aaf54267db7d7c367839aaf71a00a2c6a65": [
    {
      id: "a1",
      index: idx(0),
      spender: "0x000000000022D473030F116dDEE9F6B43aC78BA3",
      spenderName: "Permit2",
      amount: null,
      approvedAt: MOCK_NOW - 41 * DAY,
      tx: "0x3fa8c1d29e70",
    },
    {
      id: "a2",
      index: idx(1),
      spender: "0x1111111254EEB25477B68fb85Ed929f73A960582",
      spenderName: "1inch Router",
      amount: 10,
      approvedAt: MOCK_NOW - 9 * DAY,
      tx: "0x8c02e7fb14a5",
    },
    {
      id: "a3",
      index: idx(0),
      spender: "0x4b1F6E0b2c13dA3f4E24C2a7Ef1C1d6A0B9f12e7",
      spenderName: null,
      amount: null,
      approvedAt: MOCK_NOW - 3 * DAY,
      tx: "0xe41b9a70c3d2",
    },
  ],
  "0x9965507d1a55bcc2695c58ba16fb37d819b0a4dc": [
    {
      id: "b1",
      index: idx(2),
      spender: "0x1111111254EEB25477B68fb85Ed929f73A960582",
      spenderName: "1inch Router",
      amount: 5,
      approvedAt: MOCK_NOW - 20 * DAY,
      tx: "0x0d9e3b71a6f4",
    },
  ],
};

export function allowancesOf(wallet: string): Allowance[] {
  return ALLOWANCES[wallet.toLowerCase()] ?? [];
}

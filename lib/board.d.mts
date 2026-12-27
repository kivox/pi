export type Column = "inbox" | "ready" | "doing" | "review" | "blocked" | "done" | "dropped";
export interface Card {
  id: number;
  kind: "code" | "docs" | "research";
  author_family: string | null;
  attempt: number;
  claim: string | null;
  title: string;
  why: string | null;
  project: string;
  asked_by: string | null;
  col: Column;
  prio: number;
  created: number;
  updated: number;
}
export interface CardView extends Card {
  /** Unfinished cards this one waits for. */
  waits: number[];
  /** Taken more than three hours ago without a note; anyone may take it over. */
  stale: boolean;
}
export interface LogLine {
  at: number;
  who: string;
  text: string;
}
export interface Board {
  me: string;
  get(id: number | string | undefined): Card;
  waits(card: Card): number[];
  history(id: number | string): LogLine[];
  add(card: { kind?: Card["kind"]; title?: string; why?: string; project?: string; prio?: number; after?: number[]; ready?: boolean }): {
    card: Card;
    isNew: boolean;
  };
  receipt(id: number | string, data: { attempt?: number; command: string; exit: number; output: string }): void;
  review(id: number | string | undefined, data: { family?: string; verdict?: "pass" | "fail"; text?: string }): void;
  roundResult(text: string, isFailure: boolean, started: number): void;
  feedback(): { card: number; summary: string } | undefined;
  take(id?: number | string, family?: string): Card | undefined;
  /** Recovery for a live claimant whose author family is unset; never changes a set family. */
  retake(id: number | string, family: string): Card;
  note(id: number | string | undefined, text: string | undefined): Card;
  move(id: number | string | undefined, to: string | undefined, why?: string): Card;
  done(id: number | string | undefined, proof: string | undefined, artifact?: string): Card;
  drop(id: number | string | undefined, why: string | undefined): Card;
  cards(filter?: { project?: string; days?: number }): CardView[];
  close(): void;
}
export const COLUMNS: Column[];
export function openBoard(options?: {
  me?: string;
  file?: string;
  known?: () => string[];
  notify?: (name: string, message: { from: string; text: string }) => void;
}): Board;
export function ago(time: number): string;
export function line(card: Card & Partial<CardView>, withProject?: boolean): string;
export function render(cards: CardView[], withProject?: boolean): string;

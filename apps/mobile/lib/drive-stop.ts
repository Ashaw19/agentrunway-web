/**
 * What Agent Runway's own records say about where a drive ended: a listing
 * appointment, a listing, a potential deal or a client's home. Shown with the
 * drive as a fact, with an answer ready to tap where the record makes the
 * reason plain. It never answers by itself, and no record means no guess.
 *
 * The phone's address for a parked car can be a door or two off, so the house
 * number may differ by 4; the record's own address is what is shown.
 */
import { atlanticISODate } from "@agent-runway/core/lib/local-date";
import type { Client, ListingAppointment } from "@agent-runway/core/types/database";

const DOORS = 4;

export interface DriveStop {
  /** Which fact to show (profile:drives.stop.*). */
  kind: "appointment" | "listing" | "potential" | "home";
  /** The address on the record, or the person's name. */
  label: string;
  /** The answer one tap gives: a purpose, maybe with who or where. Null: the fact alone. */
  answer: string | null;
}

export interface StopRecords {
  listings: readonly Pick<ListingAppointment, "property_address" | "appointment_date" | "status">[];
  pipeline: readonly { address?: string | null }[];
  clients: readonly Pick<Client, "name" | "street_address" | "city" | "is_client" | "personal_circle" | "archived_at">[];
}

const KINDS = new Set(["rue", "chemin", "ch", "avenue", "av", "ave", "boulevard", "boul", "route", "rte", "allee", "the"]);

/** "12 Sample Dr, Saint John" is house 12 on "sample" (the same rule as ShowingMatch.swift). */
export function houseAndStreet(address: string | null | undefined): { house: number; street: string } | null {
  const words = (address ?? "").normalize("NFD").replace(/[\u0300-\u036f']/g, "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const house = parseInt(words[0] ?? "", 10);
  if (!(house > 0)) return null;
  const rest = words.slice(1).filter((w) => !KINDS.has(w));
  if (!rest[0]) return null;
  if (!["st", "saint", "ste", "sainte"].includes(rest[0])) return { house, street: rest[0] };
  return rest[1] ? { house, street: `st ${rest[1]}` } : null;
}

const plain = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();

export function driveStop(toPlace: string | null, startedAt: string, records: StopRecords): DriveStop | null {
  const here = houseAndStreet(toPlace);
  if (!here || !toPlace) return null;
  const town = plain(toPlace.split(",").slice(1).join(","));
  const day = atlanticISODate(new Date(startedAt));

  const nearest = <T>(rows: readonly T[], address: (row: T) => string | null | undefined, city?: (row: T) => string | null | undefined): T | null => {
    let best: { row: T; off: number } | null = null;
    for (const row of rows) {
      const there = houseAndStreet(address(row));
      if (!there || there.street !== here.street) continue;
      const theirTown = plain(city?.(row) ?? "");
      if (town && theirTown && town !== theirTown) continue;
      const off = Math.abs(there.house - here.house);
      if (off <= DOORS && (!best || off < best.off)) best = { row, off };
    }
    return best?.row ?? null;
  };

  const appointment = nearest(
    records.listings.filter((l) => l.appointment_date === day && l.status === "scheduled"),
    (l) => l.property_address,
  );
  if (appointment) return { kind: "appointment", label: appointment.property_address!, answer: "Listing appointment" };

  const listing = nearest(records.listings, (l) => l.property_address);
  if (listing) return { kind: "listing", label: listing.property_address!, answer: null };

  const potential = nearest(records.pipeline, (p) => p.address);
  if (potential) return { kind: "potential", label: potential.address!, answer: null };

  const client = nearest(records.clients.filter((c) => c.is_client && !c.archived_at), (c) => c.street_address, (c) => c.city);
  if (client) {
    // Family or a friend as well: the visit could be either, so nothing is suggested.
    const personal = client.personal_circle === "family" || client.personal_circle === "friend";
    return { kind: "home", label: client.name, answer: personal ? null : `Client meeting, ${client.name}` };
  }
  return null;
}

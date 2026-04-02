import { Injectable, BadRequestException, InternalServerErrorException } from '@nestjs/common';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import OpenAI from 'openai';
import venuesData from '../data/venues.json';

type TimeOfDay = 'morning' | 'afternoon' | 'evening' | 'night';

const DAY_ALIASES: Record<string, string> = {
  mon: 'Monday',
  monday: 'Monday',
  tue: 'Tuesday',
  tues: 'Tuesday',
  tuesday: 'Tuesday',
  wed: 'Wednesday',
  weds: 'Wednesday',
  wednesday: 'Wednesday',
  thu: 'Thursday',
  thur: 'Thursday',
  thurs: 'Thursday',
  thursday: 'Thursday',
  fri: 'Friday',
  friday: 'Friday',
  sat: 'Saturday',
  saturday: 'Saturday',
  sun: 'Sunday',
  sunday: 'Sunday',
};

const TIME_ALIASES: Record<string, TimeOfDay> = {
  morning: 'morning',
  breakfast: 'morning',
  brunch: 'morning',
  afternoon: 'afternoon',
  lunch: 'afternoon',
  evening: 'evening',
  dinner: 'evening',
  drinks: 'evening',
  'happy hour': 'evening',
  night: 'night',
  'late night': 'night',
};

export interface ParsedQuery {
  budget: number | null;
  guestCount: number | null;
  location: string | null;
  date: string | null;
  dayOfWeek: string | null;
  time: TimeOfDay | null;
  occasion: string | null;
  issues: string;
  improvedPrompt: string;
}

export interface Venue {
  id: number;
  name: string;
  minBudget: number | null;
  maxGuestCount: number | null;
  location: string;
  availableDays: string[];
  openTimes: string[];
  occasions: string[];
  issues?: string;
  improvedPrompt?: string;
}

export interface ParsedQueryValidation {
  isValid: boolean;
  issues: string[];
  suggestedQuery: string | null;
}

export interface SearchVenuesResponse {
  success: boolean;
  originalQuery: string;
  parsedFilters: ParsedQuery;
  validation: ParsedQueryValidation;
  issues: string;
  improvedPrompt: string;
  venues: Venue[];
}

@Injectable()
export class SearchService {
  private openai: OpenAI | null = null;

  constructor() {}

  async searchVenues(query: string): Promise<SearchVenuesResponse> {
    if (!query || !query.trim()) {
      throw new BadRequestException('Query is required.');
    }

    const parsed = await this.parseQueryWithAI(query);
    const validation = this.validateParsedQuery(parsed);
    const issues = validation.issues.join(' ').trim();
    const improvedPrompt = validation.suggestedQuery ?? parsed.improvedPrompt;

    if (!validation.isValid) {
      return {
        success: false,
        originalQuery: query,
        parsedFilters: parsed,
        validation,
        issues,
        improvedPrompt,
        venues: [],
      };
    }

    const matchedVenues = this.filterVenues(parsed);

    return {
      success: true,
      originalQuery: query,
      parsedFilters: parsed,
      validation,
      issues: parsed.issues,
      improvedPrompt: parsed.improvedPrompt,
      venues: matchedVenues,
    };
  }

  private getOpenAIClient(): OpenAI {
    if (this.openai) {
      return this.openai;
    }

    const apiKey = this.getOpenAiApiKey();

    if (!apiKey) {
      throw new InternalServerErrorException('OPENAI_API_KEY is missing.');
    }

    this.openai = new OpenAI({ apiKey });
    return this.openai;
  }

  private getOpenAiApiKey(): string | null {
    const fromProcessEnv = process.env.OPENAI_API_KEY?.trim();

    if (fromProcessEnv) {
      return fromProcessEnv;
    }

    const envFilePaths = [resolve(process.cwd(), 'src/.env'), resolve(process.cwd(), '.env')];

    for (const envFilePath of envFilePaths) {
      if (!existsSync(envFilePath)) {
        continue;
      }

      const fileContents = readFileSync(envFilePath, 'utf8');
      const keyMatch = fileContents.match(/^\s*OPENAI_API_KEY\s*=\s*(.+)\s*$/m);

      if (!keyMatch?.[1]) {
        continue;
      }

      const parsedKey = keyMatch[1].trim().replace(/^['"]|['"]$/g, '');

      if (!parsedKey) {
        continue;
      }

      process.env.OPENAI_API_KEY = parsedKey;
      return parsedKey;
    }

    return null;
  }

  private async parseQueryWithAI(query: string): Promise<ParsedQuery> {
    const today = new Date().toISOString().split('T')[0];

    const prompt = `
            You extract structured venue-search filters from user requests.

            Return ONLY valid JSON with this exact shape:
            {
            "budget": number | null,
            "guestCount": number | null,
            "location": string | null,
            "date": string | null,
            "dayOfWeek": string | null,
            "time": "morning" | "afternoon" | "evening" | "night" | null,
            "occasion": string | null,
            "issues": string,
            "improvedPrompt": string
            }

            Rules:
            - budget = maximum total budget the user can spend
            - guestCount = number of guests
            - location = neighborhood or borough if mentioned
            - date = ISO format YYYY-MM-DD if a date is inferable, otherwise null
            - dayOfWeek = full weekday like "Saturday" if inferable, otherwise null
            - time = map phrases like:
                brunch -> morning
                lunch -> afternoon
                dinner -> evening
                drinks -> evening
                late night -> night
            - occasion should be capitalized like "Birthday", "Wedding", "Office Party", etc.
            - If a field is missing or cannot be extrapolated, use null.
            - If the user request is malformed or too vague to infer at least two filters, set:
              issues = a concise user-facing issue message
              improvedPrompt = a full rewritten request the user can copy and use
            - If the request is clear enough, set issues and improvedPrompt to empty strings.
            - Return ONLY the JSON object with these exact keys.
            - Today is ${today}.
            `;

    const response = await this.getOpenAIClient().responses.create({
      model: 'gpt-4.1-mini',
      input: [
        {
          role: 'system',
          content: prompt,
        },
        {
          role: 'user',
          content: query,
        },
      ],
    });

    const text = response.output_text?.trim();

    if (!text) {
      throw new BadRequestException('AI parsing failed.');
    }

    try {
      const raw = JSON.parse(this.extractJsonString(text)) as Record<string, unknown>;
      return this.normalizeParsedQuery(raw);
    } catch {
      throw new BadRequestException('AI returned invalid JSON.');
    }
  }

  private extractJsonString(text: string): string {
    const jsonFence = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);

    if (jsonFence?.[1]) {
      return jsonFence[1].trim();
    }

    return text;
  }

  private normalizeParsedQuery(raw: Record<string, unknown>): ParsedQuery {
    const date = this.normalizeDate(raw.date);
    const normalizedDay = this.normalizeDayOfWeek(raw.dayOfWeek ?? this.dayOfWeekFromDate(date));
    const budget = this.normalizeNumber(raw.budget);
    const guestCountRaw = this.normalizeNumber(raw.guestCount);

    return {
      budget: budget === null ? null : Math.round(budget),
      guestCount: guestCountRaw === null ? null : Math.round(guestCountRaw),
      location: this.normalizeNullableString(raw.location),
      date,
      dayOfWeek: normalizedDay,
      time: this.normalizeTime(raw.time),
      occasion: this.normalizeNullableString(raw.occasion),
      issues: this.normalizeNullableString(raw.issues) ?? '',
      improvedPrompt: this.normalizeNullableString(raw.improvedPrompt) ?? '',
    };
  }

  private normalizeNullableString(value: unknown): string | null {
    if (typeof value !== 'string') {
      return null;
    }

    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  private normalizeNumber(value: unknown): number | null {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }

    if (typeof value === 'string') {
      const cleaned = value.replace(/[$,\s]/g, '');
      const parsed = Number(cleaned);
      return Number.isFinite(parsed) ? parsed : null;
    }

    return null;
  }

  private normalizeDate(value: unknown): string | null {
    const date = this.normalizeNullableString(value);

    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return null;
    }

    const parsed = new Date(`${date}T00:00:00Z`);
    return Number.isNaN(parsed.getTime()) ? null : date;
  }

  private dayOfWeekFromDate(date: string | null): string | null {
    if (!date) {
      return null;
    }

    const parsed = new Date(`${date}T00:00:00Z`);

    if (Number.isNaN(parsed.getTime())) {
      return null;
    }

    const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    return days[parsed.getUTCDay()] ?? null;
  }

  private normalizeDayOfWeek(value: unknown): string | null {
    const day = this.normalizeNullableString(value);

    if (!day) {
      return null;
    }

    const normalized = DAY_ALIASES[day.toLowerCase()];
    return normalized ?? null;
  }

  private normalizeTime(value: unknown): TimeOfDay | null {
    const time = this.normalizeNullableString(value);

    if (!time) {
      return null;
    }

    const normalized = TIME_ALIASES[time.toLowerCase()];
    return normalized ?? null;
  }

  private validateParsedQuery(parsed: ParsedQuery): ParsedQueryValidation {
    const issues: string[] = [];
    const suggestions: string[] = [];

    if (parsed.guestCount !== null && parsed.guestCount <= 0) {
      issues.push('Guest count must be greater than 0.');
      suggestions.push('Try a query with a valid guest count, like "for 40 people".');
    }

    if (parsed.budget !== null && parsed.budget <= 0) {
      issues.push('Budget must be greater than 0.');
      suggestions.push('Try a query with a valid budget, like "with a budget of 2000".');
    }

    if (
      parsed.dayOfWeek &&
      (parsed.dayOfWeek === 'Friday' || parsed.dayOfWeek === 'Saturday' || parsed.dayOfWeek === 'Sunday') &&
      parsed.budget !== null &&
      parsed.budget < 1000
    ) {
      issues.push('Weekend bookings require a minimum budget of 1000.');
      suggestions.push(
        'Increase the budget or choose a weekday, for example "birthday in Brooklyn for 30 people next Thursday with a budget of 1200".',
      );
    }

    if (parsed.guestCount !== null && parsed.guestCount > 150) {
      issues.push('No venue in this dataset can support more than 150 guests.');
      suggestions.push('Lower the guest count to 150 or fewer.');
    }

    const inferredFieldCount = [
      parsed.budget,
      parsed.guestCount,
      parsed.location,
      parsed.date,
      parsed.dayOfWeek,
      parsed.time,
      parsed.occasion,
    ].filter((value) => value !== null).length;

    if (inferredFieldCount < 2) {
      issues.push(parsed.issues || 'Your request is too vague or malformed to infer enough search filters.');
      suggestions.push(
        parsed.improvedPrompt ||
          'Try: "Find a birthday venue in Brooklyn for 40 guests next Saturday evening with a budget of 2500".',
      );
    }

    return {
      isValid: issues.length === 0,
      issues,
      suggestedQuery: suggestions.length > 0 ? suggestions[0] : null,
    };
  }

  private filterVenues(parsed: ParsedQuery): Venue[] {
    const venues = venuesData as Venue[];
    const requestedDay = parsed.dayOfWeek?.toLowerCase() ?? null;
    const requestedTime = parsed.time?.toLowerCase() ?? null;
    const requestedOccasion = parsed.occasion?.toLowerCase() ?? null;
    const hasPrimaryConstraints = parsed.budget !== null || parsed.guestCount !== null;

    const passesGuest = (venue: Venue): boolean => {
      if (parsed.guestCount === null) {
        return true;
      }

      if (venue.maxGuestCount === null) {
        return true;
      }

      return venue.maxGuestCount >= parsed.guestCount;
    };

    const passesBudget = (venue: Venue, multiplier = 1): boolean => {
      if (parsed.budget === null) {
        return true;
      }

      if (venue.minBudget === null) {
        return true;
      }

      return venue.minBudget <= Math.round(parsed.budget * multiplier);
    };

    const secondaryScore = (venue: Venue): number => {
      let score = 0;

      if (parsed.location && this.locationMatches(parsed.location, venue.location)) {
        score += 3;
      }

      if (requestedDay && venue.availableDays.some((day) => day.toLowerCase() === requestedDay)) {
        score += 2;
      }

      if (requestedTime && venue.openTimes.some((time) => time.toLowerCase() === requestedTime)) {
        score += 2;
      }

      if (requestedOccasion) {
        const occasionMatches = venue.occasions
          .map((occasion) => occasion.toLowerCase())
          .some(
            (occasion) =>
              occasion === requestedOccasion ||
              occasion.includes(requestedOccasion) ||
              requestedOccasion.includes(occasion),
          );

        if (occasionMatches) {
          score += 3;
        }
      }

      return score;
    };

    const sortByFit = (candidates: Venue[]): Venue[] => {
      return [...candidates].sort((a, b) => {
        const scoreDelta = secondaryScore(b) - secondaryScore(a);

        if (scoreDelta !== 0) {
          return scoreDelta;
        }

        if (parsed.budget !== null) {
          const aBudgetGap = Math.abs((a.minBudget ?? parsed.budget) - parsed.budget);
          const bBudgetGap = Math.abs((b.minBudget ?? parsed.budget) - parsed.budget);

          if (aBudgetGap !== bBudgetGap) {
            return aBudgetGap - bBudgetGap;
          }
        }

        return a.id - b.id;
      });
    };

    if (hasPrimaryConstraints) {
      const primaryStrict = venues.filter((venue) => passesGuest(venue) && passesBudget(venue));

      if (primaryStrict.length > 0) {
        return sortByFit(primaryStrict);
      }

      if (parsed.budget !== null) {
        const primaryBudgetFlex = venues.filter((venue) => passesGuest(venue) && passesBudget(venue, 1.35));

        if (primaryBudgetFlex.length > 0) {
          return sortByFit(primaryBudgetFlex);
        }
      }

      const primaryGuestOnly = venues.filter((venue) => passesGuest(venue));
      return sortByFit(primaryGuestOnly);
    }

    const secondaryFiltered = venues.filter((venue) => {
      if (parsed.location && !this.locationMatches(parsed.location, venue.location)) {
        return false;
      }

      if (requestedDay && !venue.availableDays.some((day) => day.toLowerCase() === requestedDay)) {
        return false;
      }

      if (requestedTime && !venue.openTimes.some((time) => time.toLowerCase() === requestedTime)) {
        return false;
      }

      if (requestedOccasion) {
        const occasionMatches = venue.occasions
          .map((occasion) => occasion.toLowerCase())
          .some(
            (occasion) =>
              occasion === requestedOccasion ||
              occasion.includes(requestedOccasion) ||
              requestedOccasion.includes(occasion),
          );

        if (!occasionMatches) {
          return false;
        }
      }

      return true;
    });

    return sortByFit(secondaryFiltered);
  }

  private locationMatches(userLocation: string, venueLocation: string): boolean {
    const user = userLocation.trim().toLowerCase();
    const venue = venueLocation.trim().toLowerCase();

    if (user === venue) {
      return true;
    }

    const boroughMap: Record<string, string[]> = {
      brooklyn: [
        'williamsburg',
        'bushwick',
        'dumbo',
        'park slope',
        'coney island',
        'red hook',
        'sunset park',
        'brooklyn heights',
        'greenpoint',
      ],
      manhattan: [
        'soho',
        'midtown',
        'chelsea',
        'tribeca',
        'east village',
        'flatiron',
        'noho',
        'financial district',
        'battery park',
        'lower east side',
        'gramercy',
        'hudson yards',
        'harlem',
        'upper west side',
        'upper east side',
      ],
      queens: ['astoria', 'long island city', 'queens'],
      bronx: ['bronx'],
    };

    if (boroughMap[user]) {
      return boroughMap[user].includes(venue);
    }

    return venue.includes(user) || user.includes(venue);
  }
}

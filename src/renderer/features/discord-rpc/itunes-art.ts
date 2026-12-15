import type { QueueSong } from '/@/shared/types/domain-types';

import { logger } from '/@/renderer/utils/logger';

const ITUNES_ENDPOINT = 'https://itunes.apple.com/search';
const REQUEST_TIMEOUT_MS = 4000;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_RESULTS = 10;

interface CacheEntry {
    expiresAt: number;
    url: null | string;
}

interface ItunesAlbumResult {
    artistName?: string;
    artworkUrl100?: string;
    collectionName?: string;
}

const cache = new Map<string, CacheEntry>();
const pending = new Map<string, Promise<null | string>>();

const normalize = (value: string): string =>
    value
        .normalize('NFKC')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();

const toCoverUrl = (result: ItunesAlbumResult): null | string => {
    const raw = result.artworkUrl100;

    if (!raw) {
        return null;
    }

    const url = raw.replace('100x100bb', '600x600bb');

    try {
        const parsed = new URL(url);

        if (parsed.protocol !== 'https:' || !parsed.hostname.endsWith('mzstatic.com')) {
            return null;
        }

        return url;
    } catch {
        return null;
    }
};

const matchesAlbum = (result: ItunesAlbumResult, artist: string, album: string): boolean => {
    const resultArtist = normalize(result.artistName ?? '');
    const resultAlbum = normalize(result.collectionName ?? '');
    const wantedArtist = normalize(artist);
    const wantedAlbum = normalize(album);

    if (!resultArtist || !resultAlbum || !wantedArtist || !wantedAlbum) {
        return false;
    }

    return (
        (resultArtist.includes(wantedArtist) || wantedArtist.includes(resultArtist)) &&
        (resultAlbum.includes(wantedAlbum) || wantedAlbum.includes(resultAlbum))
    );
};

const fetchAlbumArt = async (artist: string, album: string): Promise<null | string> => {
    const term = encodeURIComponent(`${artist} ${album}`);
    const response = await fetch(
        `${ITUNES_ENDPOINT}?term=${term}&entity=album&limit=${MAX_RESULTS}`,
        {
            headers: { Accept: 'application/json' },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        },
    );

    if (!response.ok) {
        return null;
    }

    const body = (await response.json()) as { results?: ItunesAlbumResult[] };

    for (const result of body.results ?? []) {
        if (!matchesAlbum(result, artist, album)) {
            continue;
        }

        const url = toCoverUrl(result);

        if (url) {
            return url;
        }
    }

    return null;
};

// Looks the album up on the public iTunes catalogue so Discord has an https
// cover it can fetch. Only the artist/album name leaves the machine.
export const getItunesAlbumArt = async (song: QueueSong): Promise<null | string> => {
    const artist = song.albumArtists?.[0]?.name || song.artistName;
    const album = song.album;

    if (!artist || !album) {
        return null;
    }

    const normalizedArtist = normalize(artist);
    const normalizedAlbum = normalize(album);

    if (
        !normalizedArtist ||
        !normalizedAlbum ||
        normalizedAlbum === 'unknown' ||
        normalizedAlbum === 'unknown album' ||
        normalizedArtist === 'unknown artist'
    ) {
        return null;
    }

    const key = `${normalizedArtist}|${normalizedAlbum}`;
    const cached = cache.get(key);

    if (cached && cached.expiresAt > Date.now()) {
        return cached.url;
    }

    const inFlight = pending.get(key);

    if (inFlight) {
        return inFlight;
    }

    const request = fetchAlbumArt(artist, album)
        .catch((error) => {
            logger.debug('iTunes album art lookup failed', { error: String(error) });
            return null;
        })
        .then((url) => {
            cache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, url });
            pending.delete(key);
            return url;
        });

    pending.set(key, request);

    return request;
};

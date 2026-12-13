import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import { app } from '../server.ts'; 

describe('Sequel API Integration Tests', () => {
  it('GET / should return 200 and API status', async () => {
    const res = await request(app).get('/');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('online');
    expect(res.body.name).toContain('Sequel');
  });

  it('GET /api/status should return 200', async () => {
    const res = await request(app).get('/api/status');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('online');
  });

  it('GET /api/invalid-route should return 404 JSON fallback', async () => {
    const res = await request(app).get('/api/invalid-route');
    expect(res.status).toBe(404);
    expect(res.body.error).toBeDefined();
    expect(res.body.error).toContain('not found');
  });

  it('POST /api/search should include Cache-Control header', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({
        results: [
          { id: 27205, title: 'Inception', release_date: '2010-07-16', overview: 'Dream heist.', poster_path: '/9gk7adHYeDvHkCSEqAvQNLV5Uge.jpg' }
        ],
        genres: [{ name: 'Sci-Fi' }],
        credits: { crew: [{ job: 'Director', name: 'Christopher Nolan' }] },
        runtime: 148,
      }),
    } as Response);

    try {
      const res = await request(app).post('/api/search').send({ query: 'Inception', type: 'movie' });
      expect(res.headers['cache-control']).toBeDefined();
      expect(res.headers['cache-control']).toContain('s-maxage=600');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('GET /api/health should include RateLimit headers', async () => {
    const res = await request(app).get('/api/health');
    expect(res.headers['ratelimit-limit']).toBeDefined();
    expect(res.headers['ratelimit-remaining']).toBeDefined();
  });
});

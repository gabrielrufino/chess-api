/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unused-vars */
import { HttpStatus, INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { MongooseModule, getModelToken } from '@nestjs/mongoose';
import { CacheModule } from '@nestjs/cache-manager';
import { MongoMemoryServer } from 'mongodb-memory-server';
import faker from '@faker-js/faker';
import * as request from 'supertest';
import { io, Socket } from 'socket.io-client';
import { JwtService } from '@nestjs/jwt';
import * as http from 'http';

import { AuthModule } from '../src/auth/auth.module';
import { AuthGuard } from '../src/auth/guards/auth.guard';
import { GameModule } from '../src/game/game.module';
import { PlayerModule } from '../src/player/player.module';
import { createPlayer } from './helpers/create-player';
import { GameDurationEnum } from 'src/game/enumerables/game-duration.enum';
import TestAgent from 'supertest/lib/agent';

describe('GameModule (e2e)', () => {
  let app: INestApplication;
  let client: TestAgent;

  let mongod: MongoMemoryServer;

  beforeEach(async () => {
    mongod = await MongoMemoryServer.create();
    const uri = mongod.getUri();
    process.env.JWT_SECRET = 'test-secret';

    const moduleRef = await Test.createTestingModule({
      imports: [
        MongooseModule.forRoot(uri),
        CacheModule.register({ isGlobal: true }),
        AuthModule,
        GameModule,
        PlayerModule,
      ],
    })
      .overrideGuard(AuthGuard)
      .useValue({
        canActivate: (context: any) => {
          const req = context.switchToHttp().getRequest();

          const userId = req.headers['x-user-id'] || faker.datatype.uuid();

          req.user = { sub: userId, isGuest: true };
          return true;
        },
      })
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe());

    await app.init();

    client = request(app.getHttpServer());
  });

  afterEach(async () => {
    if (app) await app.close();
    if (mongod) {
      await mongod.stop();
    }
  });

  describe('POST /games', () => {
    it('Should create a new game when receive correct data', async () => {
      const { authUserId } = await createPlayer(app);

      const response = await client
        .post('/games')
        .set('x-user-id', authUserId)
        .send({
          duration: GameDurationEnum.OneMinute,
        });

      expect(response.status).toBe(HttpStatus.CREATED);

      expect(response.body.whitePlayerId).toBeDefined();

      expect(response.body.blackPlayerId).toBeUndefined();
    });

    it('Should return a validation error when does not receive duration', async () => {
      const { authUserId } = await createPlayer(app);

      return request(app.getHttpServer())
        .post('/games')
        .set('x-user-id', authUserId)
        .send({})
        .expect(400);
    });

    it('Should return an error when the player does not exist', async () => {
      return request(app.getHttpServer())
        .post('/games')
        .set('x-user-id', faker.datatype.uuid()) // invalid user
        .send({
          duration: GameDurationEnum.FiveMinutes,
        })
        .expect(HttpStatus.NOT_FOUND)
        .expect({
          message: 'Player not found',
          error: 'Not Found',
          statusCode: 404,
        });
    });

    it('Should join an existing waiting game', async () => {
      const { authUserId: player1Id } = await createPlayer(app);

      const { authUserId: player2Id } = await createPlayer(app);

      // Player 1 creates game
      const res1 = await request(app.getHttpServer())
        .post('/games')
        .set('x-user-id', player1Id)
        .send({ duration: GameDurationEnum.FiveMinutes });

      expect(res1.status).toBe(HttpStatus.CREATED);

      // Player 2 joins gam
      const res2 = await request(app.getHttpServer())
        .post('/games')
        .set('x-user-id', player2Id)
        .send({ duration: GameDurationEnum.FiveMinutes });

      expect(res2.status).toBe(HttpStatus.CREATED);

      // Should be the same game ID

      expect(res2.body._id).toBe(res1.body._id);

      expect(res2.body.whitePlayerId).toBeDefined();

      expect(res2.body.blackPlayerId).toBeDefined();
    });
  });

  describe('GET /games/durations', () => {
    it('Should return available game durations', async () => {
      const { authUserId } = await createPlayer(app);

      const response = await client
        .get('/games/durations')
        .set('x-user-id', authUserId);

      expect(response.status).toBe(HttpStatus.OK);
      expect(Array.isArray(response.body)).toBe(true);
      expect(response.body.length).toBeGreaterThan(0);
      expect(response.body[0]).toBeDefined();
    });
  });

  describe('GET /games', () => {
    it('Should list all the games', () => {
      return request(app.getHttpServer())
        .get('/games')
        .set('x-user-id', faker.datatype.uuid())
        .expect(200)
        .expect({ data: [], total: 0 });
    });
  });

  describe('GET /games/:id', () => {
    it('Should return a game', async () => {
      const { authUserId, player } = await createPlayer(app);

      const createdGameResponse = await client
        .post('/games')
        .set('x-user-id', authUserId)
        .send({
          duration: GameDurationEnum.OneMinute,
        });

      const gameId = createdGameResponse.body._id as string;

      const response = await client
        .get(`/games/${gameId}`)
        .set('x-user-id', authUserId);

      expect(response.status).toBe(HttpStatus.OK);
      expect(response.body._id).toBe(gameId);
      expect(response.body.whitePlayerId).toBeDefined();
    });

    it('Should throw 400 Bad Request if invalid MongoDB ObjectId is provided', async () => {
      const { authUserId } = await createPlayer(app);

      const res = await request(app.getHttpServer())
        .get('/games/invalid-id')
        .set('x-user-id', authUserId)
        .expect(400);

      expect(res.body.message).toBe('Invalid MongoDB ObjectId');
    });

    it('Should return 404 if game does not exist', async () => {
      const { authUserId } = await createPlayer(app);
      const nonExistentId = '000000000000000000000001';

      await client
        .get(`/games/${nonExistentId}`)
        .set('x-user-id', authUserId)
        .expect(HttpStatus.NOT_FOUND);
    });
  });

  describe('Play Game', () => {
    it('Should play a full game of chess until checkmate', async () => {
      const { authUserId: player1Id } = await createPlayer(app);

      const { authUserId: player2Id } = await createPlayer(app);

      // Player 1 creates game
      const res1 = await request(app.getHttpServer())
        .post('/games')
        .set('x-user-id', player1Id)
        .send({ duration: GameDurationEnum.FiveMinutes });

      const gameId = res1.body._id;

      // Player 2 joins game
      await request(app.getHttpServer())
        .post('/games')
        .set('x-user-id', player2Id)
        .send({ duration: GameDurationEnum.FiveMinutes });

      // Get board
      const boardRes = await request(app.getHttpServer())
        .get(`/games/${gameId}/board`)
        .set('x-user-id', player1Id)
        .expect(200);

      expect(boardRes.body.fen).toBeDefined();

      expect(boardRes.body.board).toBeDefined();

      // Scholar's Mate Sequence
      const moves = [
        { player: player1Id, move: 'e4' },

        { player: player2Id, move: 'e5' },

        { player: player1Id, move: 'Bc4' },

        { player: player2Id, move: 'Nc6' },

        { player: player1Id, move: 'Qh5' },

        { player: player2Id, move: 'Nf6' },

        { player: player1Id, move: 'Qxf7#' },
      ];

      for (const m of moves) {
        // List moves before
        const movesRes = await request(app.getHttpServer())
          .get(`/games/${gameId}/moves`)
          .set('x-user-id', m.player)
          .expect(200);
        expect(Array.isArray(movesRes.body)).toBeTruthy();
        expect(movesRes.body).toContain(m.move);

        // Make move
        await request(app.getHttpServer())
          .post(`/games/${gameId}/moves`)
          .set('x-user-id', m.player)
          .send({ move: m.move })
          .expect(201); // Created status
      }

      // Game should be Checkmate now
      const gameAfter = await request(app.getHttpServer())
        .get(`/games/${gameId}`)
        .set('x-user-id', player1Id)
        .expect(200);

      expect(gameAfter.body.status).toBe('CHECKMATE');

      // Attempting to play after checkmate should fail
      await request(app.getHttpServer())
        .post(`/games/${gameId}/moves`)
        .set('x-user-id', player2Id)
        .send({ move: 'd6' })
        .expect(400); // Bad Request
    });
  });

  describe('Time Control', () => {
    it('Should allow a player to claim timeout when opponent time expires', async () => {
      const { authUserId: player1Id } = await createPlayer(app);

      const { authUserId: player2Id } = await createPlayer(app);

      // Player 1 creates game (1min)
      const res1 = await request(app.getHttpServer())
        .post('/games')
        .set('x-user-id', player1Id)
        .send({ duration: GameDurationEnum.OneMinute });

      const gameId = res1.body._id;

      // Player 2 joins game
      await request(app.getHttpServer())
        .post('/games')
        .set('x-user-id', player2Id)
        .send({ duration: GameDurationEnum.OneMinute });

      // Hack the database to make it look like 2 minutes have passed

      const gameModel = app.get(getModelToken('Game'));

      await gameModel.findByIdAndUpdate(gameId, {
        lastMoveAt: new Date(Date.now() - 120000),
      });

      // Player 2 claims timeout because player 1 didn't move
      const claimRes = await request(app.getHttpServer())
        .post(`/games/${gameId}/claim-timeout`)
        .set('x-user-id', player2Id)
        .expect(201);

      expect(claimRes.body.status).toBe('TIMEOUT');
    });

    it('Should throw bad request if a move is made after time expires', async () => {
      const { authUserId: player1Id } = await createPlayer(app);

      const { authUserId: player2Id } = await createPlayer(app);

      const res1 = await request(app.getHttpServer())
        .post('/games')
        .set('x-user-id', player1Id)
        .send({ duration: GameDurationEnum.OneMinute });

      const gameId = res1.body._id;

      await request(app.getHttpServer())
        .post('/games')
        .set('x-user-id', player2Id)
        .send({ duration: GameDurationEnum.OneMinute });

      // Hack the database

      const gameModel = app.get(getModelToken('Game'));

      await gameModel.findByIdAndUpdate(gameId, {
        lastMoveAt: new Date(Date.now() - 120000),
      });

      // Player 1 tries to move but time is up
      await request(app.getHttpServer())
        .post(`/games/${gameId}/moves`)
        .set('x-user-id', player1Id)
        .send({ move: 'e4' })
        .expect(400); // Bad Request
    });
  });

  describe('WebSockets', () => {
    let ioClient: Socket;

    afterEach(() => {
      if (ioClient) {
        ioClient.disconnect();
      }
    });

    it('Should receive game-updated event when a move is made', (done) => {
      app
        .listen(0)
        .then(async () => {
          const port = app.getHttpServer().address().port;

          const { authUserId: player1Id } = await createPlayer(app);

          const { authUserId: player2Id } = await createPlayer(app);

          const res1 = await request(app.getHttpServer())
            .post('/games')
            .set('x-user-id', player1Id)
            .send({ duration: GameDurationEnum.FiveMinutes });

          const gameId = res1.body._id;

          await request(app.getHttpServer())
            .post('/games')
            .set('x-user-id', player2Id)
            .send({ duration: GameDurationEnum.FiveMinutes });

          const jwtService = app.get(JwtService);
          const token = jwtService.sign({ sub: player1Id, isGuest: true });

          ioClient = io(`http://127.0.0.1:${port}`, {
            transports: ['websocket'],
            forceNew: true,
            reconnection: false,
            auth: {
              token,
            },
          });

          let moveMade = false;

          ioClient.on('game-updated', (payload: any) => {
            if (!moveMade) return;

            expect(payload.game).toBeDefined();

            expect(payload.board).toBeDefined();
            done();
          });

          ioClient.on('connect', () => {
            ioClient.emit('join-game', gameId, () => {
              moveMade = true;
              void (async () => {
                await request(app.getHttpServer())
                  .post(`/games/${gameId}/moves`)
                  .set('x-user-id', player1Id)
                  .send({ move: 'e4' });
              })();
            });
          });
        })
        .catch(done);
    });
  });

  describe('Timeouts', () => {
    it('Should return 400 and set game to timeout if player time is up when making a move', async () => {
      const { authUserId: player1Id } = await createPlayer(app);
      const { authUserId: player2Id } = await createPlayer(app);

      // Create game
      const createdRes = await client
        .post('/games')
        .set('x-user-id', player1Id)
        .send({ duration: GameDurationEnum.OneMinute })
        .expect(HttpStatus.CREATED);

      const gameId = createdRes.body._id as string;

      // Join game (matchmaking)
      await client
        .post('/games')
        .set('x-user-id', player2Id)
        .send({ duration: GameDurationEnum.OneMinute })
        .expect(HttpStatus.CREATED);

      // White makes move
      await client
        .post(`/games/${gameId}/moves`)
        .set('x-user-id', player1Id)
        .send({ move: 'e4' })
        .expect(HttpStatus.CREATED);

      // Manually edit the game in DB to simulate timeout for Black
      const { GameService } = await import('../src/game/services/game.service');
      const gameService = app.get(GameService);
      const gameModel = (gameService as any).gameModel;
      const game = await gameModel.findById(gameId);
      // Set lastMoveAt to 2 minutes ago
      game.lastMoveAt = new Date(Date.now() - 120000);
      await game.save();

      // Black tries to move, should get timeout
      const moveRes = await client
        .post(`/games/${gameId}/moves`)
        .set('x-user-id', player2Id)
        .send({ move: 'e5' })
        .expect(HttpStatus.BAD_REQUEST);

      expect(moveRes.body.message).toContain('Time is up');
    });

    it('Should allow claiming a timeout', async () => {
      const { authUserId: player1Id } = await createPlayer(app);
      const { authUserId: player2Id } = await createPlayer(app);

      const createdRes = await client
        .post('/games')
        .set('x-user-id', player1Id)
        .send({ duration: GameDurationEnum.OneMinute })
        .expect(HttpStatus.CREATED);

      const gameId = createdRes.body._id as string;

      await client
        .post('/games')
        .set('x-user-id', player2Id)
        .send({ duration: GameDurationEnum.OneMinute })
        .expect(HttpStatus.CREATED);

      // Manually edit the game in DB to simulate timeout for White
      const { GameService } = await import('../src/game/services/game.service');
      const gameService = app.get(GameService);
      const gameModel = (gameService as any).gameModel;
      const game = await gameModel.findById(gameId);
      // Set lastMoveAt to 2 minutes ago
      game.lastMoveAt = new Date(Date.now() - 120000);
      await game.save();

      // claim timeout
      await client
        .post(`/games/${gameId}/claim-timeout`)
        .set('x-user-id', player2Id)
        .expect(HttpStatus.CREATED);
    });
  });

  describe('SSE', () => {
    it('Should receive game updates via SSE', (done) => {
      app
        .listen(0)
        .then(async () => {
          const port = app.getHttpServer().address().port;

          const { authUserId: player1Id } = await createPlayer(app);
          const { authUserId: player2Id } = await createPlayer(app);

          const res1 = await request(app.getHttpServer())
            .post('/games')
            .set('x-user-id', player1Id)
            .send({ duration: GameDurationEnum.FiveMinutes });

          const gameId = res1.body._id as string;

          await request(app.getHttpServer())
            .post('/games')
            .set('x-user-id', player2Id)
            .send({ duration: GameDurationEnum.FiveMinutes });

          const jwtService = app.get(JwtService);
          const token = jwtService.sign({ sub: player1Id, isGuest: true });

          // Connect using http.get
          const req = http.get(
            `http://127.0.0.1:${port}/games/${gameId}/sse?token=${token}`,
            (res) => {
              expect(res.statusCode).toBe(200);
              expect(res.headers['content-type']).toContain(
                'text/event-stream',
              );

              let buffer = '';
              let eventsCount = 0;

              res.on('data', (chunk) => {
                const chunkStr = chunk.toString();
                buffer += chunkStr;
                // SSE events are separated by double newlines (\n\n)
                const parts = buffer.split('\n\n');
                // The last part might be incomplete, so keep it in buffer
                buffer = parts.pop() || '';

                for (const part of parts) {
                  const lines = part.split('\n');
                  const dataLine = lines.find((line) =>
                    line.trim().startsWith('data:'),
                  );
                  if (dataLine) {
                    const dataStr = dataLine.replace(/^data:\s*/, '').trim();
                    const payload = JSON.parse(dataStr);
                    eventsCount++;

                    if (eventsCount === 1) {
                      // Initial state event
                      expect(payload.game).toBeDefined();
                      expect(payload.board).toBeDefined();

                      // Trigger a move now that connection is verified
                      void (async () => {
                        try {
                          await request(app.getHttpServer())
                            .post(`/games/${gameId}/moves`)
                            .set('x-user-id', player1Id)
                            .send({ move: 'e4' });
                        } catch (err) {
                          done(err);
                        }
                      })();
                    } else if (eventsCount === 2) {
                      // Live update event
                      expect(payload.game).toBeDefined();
                      expect(payload.board).toBeDefined();
                      expect(payload.game.pgn).toContain('e4');
                      req.destroy();
                      done();
                    }
                  }
                }
              });
            },
          );

          req.on('error', (err) => {
            done(err);
          });
        })
        .catch(done);
    });
  });

  describe('POST /games/:id/resign', () => {
    it('Should allow a player to resign and end the game with opponent as winner', async () => {
      const { authUserId: player1Id } = await createPlayer(app);
      const { authUserId: player2Id } = await createPlayer(app);

      const res1 = await client
        .post('/games')
        .set('x-user-id', player1Id)
        .send({ duration: GameDurationEnum.FiveMinutes });

      const gameId = res1.body._id as string;

      const res2 = await client
        .post('/games')
        .set('x-user-id', player2Id)
        .send({ duration: GameDurationEnum.FiveMinutes });

      // Player 1 (white) resigns
      const resignRes = await client
        .post(`/games/${gameId}/resign`)
        .set('x-user-id', player1Id)
        .expect(HttpStatus.OK);

      expect(resignRes.body.status).toBe('RESIGNED');
      expect(resignRes.body.winnerId).toBe(res2.body.blackPlayerId);
      expect(resignRes.body.pgn).toContain('[Result "0-1"]');
    });

    it('Should return 403 if non-player tries to resign', async () => {
      const { authUserId: player1Id } = await createPlayer(app);
      const { authUserId: player2Id } = await createPlayer(app);
      const { authUserId: outsiderId } = await createPlayer(app);

      const res1 = await client
        .post('/games')
        .set('x-user-id', player1Id)
        .send({ duration: GameDurationEnum.FiveMinutes });

      const gameId = res1.body._id as string;

      await client
        .post('/games')
        .set('x-user-id', player2Id)
        .send({ duration: GameDurationEnum.FiveMinutes });

      await client
        .post(`/games/${gameId}/resign`)
        .set('x-user-id', outsiderId)
        .expect(HttpStatus.FORBIDDEN);
    });

    it('Should return 400 if trying to resign a finished game', async () => {
      const { authUserId: player1Id } = await createPlayer(app);
      const { authUserId: player2Id } = await createPlayer(app);

      const res1 = await client
        .post('/games')
        .set('x-user-id', player1Id)
        .send({ duration: GameDurationEnum.FiveMinutes });

      const gameId = res1.body._id as string;

      await client
        .post('/games')
        .set('x-user-id', player2Id)
        .send({ duration: GameDurationEnum.FiveMinutes });

      // Player 1 resigns
      await client
        .post(`/games/${gameId}/resign`)
        .set('x-user-id', player1Id)
        .expect(HttpStatus.OK);

      // Trying to resign again should fail
      await client
        .post(`/games/${gameId}/resign`)
        .set('x-user-id', player1Id)
        .expect(HttpStatus.BAD_REQUEST);
    });
  });
});

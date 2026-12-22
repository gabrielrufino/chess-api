import { JwtService } from '@nestjs/jwt';
import { Test, TestingModule } from '@nestjs/testing';
import { CACHE_MANAGER } from '@nestjs/cache-manager';

import { GameController } from './game.controller';
import { GameService } from '../services/game.service';
import { AuthGuard } from '../../auth/guards/auth.guard';
import { SseAuthGuard } from '../../auth/guards/sse-auth.guard';
import { GameDurationEnum } from '../enumerables/game-duration.enum';
import { NotFoundException, UnauthorizedException } from '@nestjs/common';

describe(GameController.name, () => {
  let controller: GameController;
  let service: GameService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [GameController],
      providers: [
        {
          provide: CACHE_MANAGER,
          useValue: {
            get: jest.fn(),
            set: jest.fn(),
          },
        },
        {
          provide: GameService,
          useValue: {
            create: jest.fn(),
            findAll: jest.fn(),
            findOne: jest.fn(),
            update: jest.fn(),
            getBoard: jest.fn(),
            getMoves: jest.fn(),
            makeMove: jest.fn(),
            getDurations: jest.fn(),
            claimTimeout: jest.fn(),
            resign: jest.fn(),
            getGameUpdates$: jest.fn(),
          },
        },
        {
          provide: JwtService,
          useValue: {},
        },
      ],
    })
      .overrideGuard(AuthGuard)
      .useValue({
        canActivate: () => true,
      })
      .overrideGuard(SseAuthGuard)
      .useValue({
        canActivate: () => true,
      })
      .compile();

    controller = module.get<GameController>(GameController);
    service = module.get<GameService>(GameService);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  describe(GameController.prototype.create.name, () => {
    it('should create a game and return a GameDto', async () => {
      const request = { user: { sub: 'user-id' } };
      const createGameDto = { duration: GameDurationEnum.FiveMinutes };
      const mockGame = {
        _id: 'game1',
        toJSON: () => ({
          _id: 'game1',
          duration: GameDurationEnum.FiveMinutes,
        }),
      };
      jest.spyOn(service, 'create').mockResolvedValue(mockGame as any);

      /* eslint-disable @typescript-eslint/no-unsafe-argument */
      const result = await controller.create(request as any, createGameDto);

      // eslint-disable-next-line @typescript-eslint/unbound-method
      expect(service.create).toHaveBeenCalledWith(createGameDto, request.user);
      expect(result).toEqual(expect.objectContaining({ _id: 'game1' }));
      /* eslint-enable @typescript-eslint/no-unsafe-argument */
    });
  });

  it('should get board', async () => {
    const boardResult = { fen: 'test-fen', board: [] };
    jest.spyOn(service, 'getBoard').mockResolvedValue(boardResult);

    const result = await controller.getBoard('1');

    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(service.getBoard).toHaveBeenCalledWith('1');
    expect(result).toEqual(boardResult);
  });

  it('should get moves', async () => {
    const movesResult = ['e4', 'd4'];
    jest.spyOn(service, 'getMoves').mockResolvedValue(movesResult);

    const result = await controller.getMoves('1');

    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(service.getMoves).toHaveBeenCalledWith('1');
    expect(result).toEqual(movesResult);
  });

  it('should make move', async () => {
    const request = { user: { sub: 'user-id' } };
    const createMoveDto = { move: 'e4' };
    const mockGame = { _id: '1', toJSON: () => ({ _id: '1' }) };
    jest.spyOn(service, 'makeMove').mockResolvedValue(mockGame as any);

    /* eslint-disable @typescript-eslint/no-unsafe-argument */
    const result = await controller.makeMove(
      request as any,
      '1',
      createMoveDto,
    );
    /* eslint-enable @typescript-eslint/no-unsafe-argument */

    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(service.makeMove).toHaveBeenCalledWith(
      '1',
      createMoveDto,
      request.user,
    );
    expect(result).toEqual(expect.objectContaining({ _id: '1' }));
  });

  it('should get durations', () => {
    const durationsResult = [
      { value: GameDurationEnum.FiveMinutes, label: '5 minutes' },
    ];
    jest.spyOn(service, 'getDurations').mockReturnValue(durationsResult);

    const result = controller.getDurations();

    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(service.getDurations).toHaveBeenCalled();
    expect(result).toEqual(durationsResult);
  });

  it('should get all games with pagination', async () => {
    const paginationQuery = { skip: 0, limit: 10 };
    // lean() returns plain objects without toJSON — mock reflects that
    const mockGame = { _id: '1', duration: GameDurationEnum.FiveMinutes };
    const mockResult = { data: [mockGame], total: 1 };

    jest.spyOn(service, 'findAll').mockResolvedValue(mockResult as any);

    const result = await controller.findAll(paginationQuery);

    // eslint-disable-next-line @typescript-eslint/unbound-method
    expect(service.findAll).toHaveBeenCalledWith(0, 10);
    expect(result.total).toBe(1);
    expect(result.data).toHaveLength(1);
    expect(result.data[0]).toEqual(expect.objectContaining({ _id: '1' }));
  });

  describe(GameController.prototype.findOne.name, () => {
    it('should return a GameDto when game exists', async () => {
      const mockGame = { _id: 'game1', toJSON: () => ({ _id: 'game1' }) };
      jest.spyOn(service, 'findOne').mockResolvedValue(mockGame as any);

      const result = await controller.findOne('game1');

      // eslint-disable-next-line @typescript-eslint/unbound-method
      expect(service.findOne).toHaveBeenCalledWith('game1');
      expect(result).toEqual(expect.objectContaining({ _id: 'game1' }));
    });

    it('should throw NotFoundException when game does not exist', async () => {
      jest.spyOn(service, 'findOne').mockResolvedValue(null);

      await expect(controller.findOne('nonexistent')).rejects.toThrow(
        'Game with ID nonexistent not found',
      );
    });
  });

  describe(GameController.prototype.claimTimeout.name, () => {
    it('should claim timeout and return a GameDto', async () => {
      const request = { user: { sub: 'user-id' } };
      const mockGame = { _id: 'game1', toJSON: () => ({ _id: 'game1' }) };
      jest.spyOn(service, 'claimTimeout').mockResolvedValue(mockGame as any);

      /* eslint-disable @typescript-eslint/no-unsafe-argument */
      const result = await controller.claimTimeout(request as any, 'game1');
      /* eslint-enable @typescript-eslint/no-unsafe-argument */

      // eslint-disable-next-line @typescript-eslint/unbound-method
      expect(service.claimTimeout).toHaveBeenCalledWith('game1', request.user);
      expect(result).toEqual(expect.objectContaining({ _id: 'game1' }));
    });
  });

  describe(GameController.prototype.resign.name, () => {
    it('should resign and return a GameDto', async () => {
      const request = { user: { sub: 'user-id' } };
      const mockGame = { _id: 'game1', toJSON: () => ({ _id: 'game1' }) };
      jest.spyOn(service, 'resign').mockResolvedValue(mockGame as any);

      /* eslint-disable @typescript-eslint/no-unsafe-argument */
      const result = await controller.resign(request as any, 'game1');
      /* eslint-enable @typescript-eslint/no-unsafe-argument */

      // eslint-disable-next-line @typescript-eslint/unbound-method
      expect(service.resign).toHaveBeenCalledWith('game1', request.user);
      expect(result).toEqual(expect.objectContaining({ _id: 'game1' }));
    });
  });

  describe(GameController.prototype.getGameSse.name, () => {
    it('should throw NotFoundException when game does not exist', async () => {
      const request = { user: { sub: 'user-id' } };
      jest.spyOn(service, 'findOne').mockResolvedValue(null);

      await expect(
        controller.getGameSse(request as any, 'game1'),
      ).rejects.toThrow(NotFoundException);
    });

    it('should throw NotFoundException when neither player is populated', async () => {
      const request = { user: { sub: 'user-id' } };
      jest.spyOn(service, 'findOne').mockResolvedValue({
        _id: 'game1',
      } as any);

      await expect(
        controller.getGameSse(request as any, 'game1'),
      ).rejects.toThrow('Player information not available');
    });

    it('should throw UnauthorizedException when user is not a player', async () => {
      const request = { user: { sub: 'outsider' } };
      jest.spyOn(service, 'findOne').mockResolvedValue({
        _id: 'game1',
        whitePlayer: { userId: { toString: () => 'player-white' } },
        blackPlayer: { userId: { toString: () => 'player-black' } },
      } as any);

      await expect(
        controller.getGameSse(request as any, 'game1'),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('should allow subscription when only whitePlayer is populated (waiting game)', async () => {
      const request = { user: { sub: 'user-id' } };
      const mockObservable = {} as any;
      jest.spyOn(service, 'findOne').mockResolvedValue({
        _id: 'game1',
        whitePlayer: { userId: { toString: () => 'user-id' } },
      } as any);
      jest.spyOn(service, 'getGameUpdates$').mockReturnValue(mockObservable);

      const result = await controller.getGameSse(request as any, 'game1');

      // eslint-disable-next-line @typescript-eslint/unbound-method
      expect(service.getGameUpdates$).toHaveBeenCalledWith('game1');
      expect(result).toBe(mockObservable);
    });

    it('should allow subscription when both players are populated', async () => {
      const request = { user: { sub: 'user-id' } };
      const mockObservable = {} as any;
      jest.spyOn(service, 'findOne').mockResolvedValue({
        _id: 'game1',
        whitePlayer: { userId: { toString: () => 'user-id' } },
        blackPlayer: { userId: { toString: () => 'opponent' } },
      } as any);
      jest.spyOn(service, 'getGameUpdates$').mockReturnValue(mockObservable);

      const result = await controller.getGameSse(request as any, 'game1');

      expect(result).toBe(mockObservable);
    });
  });
});

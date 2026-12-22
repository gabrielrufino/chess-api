import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  UseGuards,
  Request,
  NotFoundException,
  Query,
  HttpCode,
  UseInterceptors,
  Sse,
  MessageEvent,
  UnauthorizedException,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import {
  ApiBearerAuth,
  ApiTags,
  ApiOkResponse,
  ApiCreatedResponse,
} from '@nestjs/swagger';
import { Public } from 'src/auth/decorators/public.decorator';
import { CacheInterceptor, CacheKey } from '@nestjs/cache-manager';

import { CreateGameDto } from '../dto/create-game.dto';
import { CreateMoveDto } from '../dto/create-move.dto';
import { GameService } from '../services/game.service';
import { AuthGuard } from 'src/auth/guards/auth.guard';
import { SseAuthGuard } from 'src/auth/guards/sse-auth.guard';
import { AuthRequest } from 'src/auth/interfaces/auth-user.interface';
import {
  GameDto,
  GameListDto,
  GameDurationDto,
  GameBoardDto,
} from '../dto/game-response.dto';
import { plainToInstance } from 'class-transformer';
import { PaginationQueryDto } from '../../common/dto/pagination-query.dto';
import { ParseMongoIdPipe } from '../../common/pipes/parse-mongo-id.pipe';

@ApiTags('Game')
@ApiBearerAuth()
@UseGuards(AuthGuard)
@Controller('games')
export class GameController {
  constructor(private readonly gameService: GameService) {}

  @ApiCreatedResponse({
    description: 'Game successfully created.',
    type: GameDto,
  })
  @Post()
  public async create(
    @Request() request: AuthRequest,
    @Body() createGameDto: CreateGameDto,
  ): Promise<GameDto> {
    const user = request.user;
    const game = await this.gameService.create(createGameDto, user);
    return plainToInstance(GameDto, game.toJSON());
  }

  @ApiOkResponse({
    description: 'List of available game durations.',
    type: [GameDurationDto],
  })
  @Public()
  @UseInterceptors(CacheInterceptor)
  @CacheKey('game_durations')
  @Get('durations')
  public getDurations(): GameDurationDto[] {
    return plainToInstance(GameDurationDto, this.gameService.getDurations());
  }

  @ApiOkResponse({
    description: 'List of games.',
    type: GameListDto,
  })
  @Get()
  public async findAll(
    @Query() paginationQuery: PaginationQueryDto,
  ): Promise<GameListDto> {
    const { skip, limit } = paginationQuery;
    const result = await this.gameService.findAll(skip, limit);
    return plainToInstance(GameListDto, {
      data: result.data,
      total: result.total,
    });
  }

  @ApiOkResponse({
    description: 'The game with the specified id.',
    type: GameDto,
  })
  @Get(':id')
  public async findOne(
    @Param('id', ParseMongoIdPipe) id: string,
  ): Promise<GameDto> {
    const game = await this.gameService.findOne(id);
    if (!game) {
      throw new NotFoundException(`Game with ID ${id} not found`);
    }
    return plainToInstance(GameDto, game);
  }

  @ApiOkResponse({
    description: 'Get board state of the game.',
    type: GameBoardDto,
  })
  @Get(':id/board')
  public async getBoard(
    @Param('id', ParseMongoIdPipe) id: string,
  ): Promise<GameBoardDto> {
    const board = await this.gameService.getBoard(id);
    return plainToInstance(GameBoardDto, board);
  }

  @ApiOkResponse({
    description: 'Get list of moves of the game.',
    type: [String],
  })
  @Get(':id/moves')
  public async getMoves(
    @Param('id', ParseMongoIdPipe) id: string,
  ): Promise<string[]> {
    const moves = await this.gameService.getMoves(id);
    return moves;
  }

  @ApiCreatedResponse({
    description: 'Make a move in the game.',
    type: GameDto,
  })
  @Post(':id/moves')
  public async makeMove(
    @Request() request: AuthRequest,
    @Param('id', ParseMongoIdPipe) id: string,
    @Body() createMoveDto: CreateMoveDto,
  ): Promise<GameDto> {
    const user = request.user;
    const game = await this.gameService.makeMove(id, createMoveDto, user);
    return plainToInstance(GameDto, game.toJSON());
  }

  @ApiCreatedResponse({
    description: 'Claim a timeout in the game.',
    type: GameDto,
  })
  @Post(':id/claim-timeout')
  public async claimTimeout(
    @Request() request: AuthRequest,
    @Param('id', ParseMongoIdPipe) id: string,
  ): Promise<GameDto> {
    const user = request.user;
    const game = await this.gameService.claimTimeout(id, user);
    return plainToInstance(GameDto, game.toJSON());
  }

  @ApiOkResponse({
    description: 'Resign the game. The opponent wins.',
    type: GameDto,
  })
  @HttpCode(200)
  @Post(':id/resign')
  public async resign(
    @Request() request: AuthRequest,
    @Param('id', ParseMongoIdPipe) id: string,
  ): Promise<GameDto> {
    const user = request.user;
    const game = await this.gameService.resign(id, user);
    return plainToInstance(GameDto, game.toJSON());
  }

  @ApiOkResponse({
    description: 'Connect to the game update stream via SSE.',
  })
  @Public()
  @UseGuards(SseAuthGuard)
  @Sse(':id/sse')
  public async getGameSse(
    @Request() request: AuthRequest,
    @Param('id', ParseMongoIdPipe) id: string,
  ): Promise<Observable<MessageEvent>> {
    const game = await this.gameService.findOne(id);
    if (!game) {
      throw new NotFoundException(`Game with ID ${id} not found`);
    }

    const userId = request.user.sub;
    const whiteUserId = game.whitePlayer?.userId?.toString();
    const blackUserId = game.blackPlayer?.userId?.toString();

    if (!whiteUserId && !blackUserId) {
      throw new NotFoundException('Player information not available');
    }

    if (whiteUserId !== userId && blackUserId !== userId) {
      throw new UnauthorizedException('You are not a player in this game');
    }

    return this.gameService.getGameUpdates$(id);
  }
}

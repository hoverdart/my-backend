import { Body, Controller, Get, Post } from '@nestjs/common';
import { AppService } from './app.service';
import { SearchService, SearchVenuesResponse } from './search/search.service';

@Controller()
export class AppController {
  constructor(
    private readonly appService: AppService,
    private readonly searchService: SearchService,
  ) {}

  @Get()
  getHello(): string {
    return this.appService.getHello();
  }

  @Post('search')
  async search(@Body() body: { query?: unknown } | undefined): Promise<SearchVenuesResponse> {
    const query = typeof body?.query === 'string' ? body.query : '';
    return this.searchService.searchVenues(query);
  }
}

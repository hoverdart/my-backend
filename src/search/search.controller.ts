import { Body, Controller, Post } from '@nestjs/common';
import { SearchService, SearchVenuesResponse } from './search.service';

@Controller('search')
export class SearchController {
  constructor(private readonly searchService: SearchService) {}

  @Post()
  async searchVenues(@Body() body: { query?: unknown } | undefined): Promise<SearchVenuesResponse> {
    const query = typeof body?.query === 'string' ? body.query : '';
    return this.searchService.searchVenues(query);
  }
}

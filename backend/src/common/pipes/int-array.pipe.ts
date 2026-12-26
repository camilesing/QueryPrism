// int-array.pipe — a bare JSON array body of integers, for the delete routes
// the frontend calls with `request.delete(url, { data: ids })` / a bare array
// (`POST /sys_variable/delete`). The global DTO validation cannot see a bare
// array (class-validator works on classes), so `{ids: 1}` or `"1"` reached the
// service as an object / string and died on `.map` with a 500 (SYSX-01).
// Members may be numbers or numeric strings (the frontend sends numbers);
// every member must be a safe integer, else 400 `common.ids_invalid`. An empty
// array is allowed — deleting nothing is a no-op the services already handle.
import { BadRequestException, Injectable, PipeTransform } from '@nestjs/common';
import { tr } from '../i18n/translate';
import { parseStrictInt } from '../utils/parse-int';

@Injectable()
export class IntArrayPipe implements PipeTransform<unknown, number[]> {
  transform(value: unknown): number[] {
    if (!Array.isArray(value)) {
      throw new BadRequestException(tr('common.ids_invalid'));
    }
    const out: number[] = [];
    for (const item of value) {
      const n = parseStrictInt(typeof item === 'string' ? item.trim() : item);
      if (n === null) {
        throw new BadRequestException(tr('common.ids_invalid'));
      }
      out.push(n);
    }
    return out;
  }
}

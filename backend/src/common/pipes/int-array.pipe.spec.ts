import { BadRequestException } from '@nestjs/common';
import { IntArrayPipe } from './int-array.pipe';

describe('IntArrayPipe (SYSX-01)', () => {
  const pipe = new IntArrayPipe();
  const bad = (v: unknown) =>
    expect(() => pipe.transform(v)).toThrow(BadRequestException);

  it('passes an array of integers / numeric strings through as numbers', () => {
    expect(pipe.transform([1, '2', ' 3 '])).toEqual([1, 2, 3]);
    expect(pipe.transform([])).toEqual([]);
  });

  it('refuses an object, a scalar, and members that are not safe integers', () => {
    bad({ ids: 1 });
    bad('1,2');
    bad(1);
    bad(null);
    bad([1.5]);
    bad(['abc']);
    bad([1e20]);
    bad([null]);
    bad([[1]]);
  });
});

import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

/** Body for `POST /chat/record/:rid/feedback` (item 19): the caller's verdict
 *  on one answer. `rating` is 1 (👍) or -1 (👎); `comment` is optional and
 *  meant for a down vote (why the answer was wrong). A re-submit replaces
 *  the earlier verdict; `DELETE` on the same route withdraws it. */
export class ChatFeedbackDto {
  @IsIn([1, -1])
  rating!: 1 | -1;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  comment?: string;
}

import { IsBoolean } from 'class-validator';

/** Body for `PUT /system/skills/:name`: enable / disable the skill as a
 *  design-reference source for the style_theme prompt. */
export class ToggleSkillDto {
  @IsBoolean()
  enabled!: boolean;
}

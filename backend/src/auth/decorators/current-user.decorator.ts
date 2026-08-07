import { createParamDecorator, ExecutionContext } from '@nestjs/common';

interface RequestUser {
  userId: string;
  email: string;
}

/**
 * Pulls the authenticated user (attached by JwtStrategy) off the request.
 * Usage: `@CurrentUser() user: RequestUser` or `@CurrentUser('userId') userId: string`.
 */
export const CurrentUser = createParamDecorator(
  (field: keyof RequestUser | undefined, ctx: ExecutionContext) => {
    const request = ctx.switchToHttp().getRequest();
    const user: RequestUser = request.user;
    return field ? user[field] : user;
  },
);

import { IsNumber, IsOptional, IsString, MaxLength } from 'class-validator';

export class SubmitProofDto {
  // base64 image or a data: URL (optional — if omitted, the photo stays as it is). The route
  // takes a body of 1 MB, see allowProofPhotos().
  @IsOptional()
  @IsString()
  @MaxLength(1_000_000)
  photoBase64?: string;

  /** @deprecated Ignored. Older versions of the app send where the phone is. */
  @IsOptional()
  @IsNumber()
  lat?: number;

  /** @deprecated Ignored, like `lat`. */
  @IsOptional()
  @IsNumber()
  lng?: number;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
}
